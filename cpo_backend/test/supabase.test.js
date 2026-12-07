import test from "node:test";
import assert from "node:assert/strict";
import { handleSupabaseRoute, isSupabaseConfigured } from "../supabase.js";
import { FixedWindowRateLimiter } from "../rate-limit.js";
import { uploadPublicationFiles } from "../../cpo_frontend/publication-upload.js";

class ResponseRecorder {
  headers = {};
  status = 200;
  body = "";
  writeHead(status, headers = {}) { this.status = status; this.headers = headers; }
  end(body = "") { this.body = body; }
  json() { return this.body ? JSON.parse(this.body) : null; }
}

test("fixed-window rate limiter blocks excess attempts and resets after expiry", () => {
  let now = 1000;
  const limiter = new FixedWindowRateLimiter({ clock: () => now, maxKeys: 2 });
  assert.equal(limiter.consume("user-a", { limit: 2, windowMs: 5000 }).allowed, true);
  assert.equal(limiter.consume("user-a", { limit: 2, windowMs: 5000 }).allowed, true);
  const blocked = limiter.consume("user-a", { limit: 2, windowMs: 5000 });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retryAfterSeconds, 5);
  assert.equal(limiter.consume("user-b", { limit: 1, windowMs: 5000 }).allowed, true);
  assert.equal(limiter.consume("user-c", { limit: 1, windowMs: 5000 }).allowed, false);
  now += 5001;
  assert.equal(limiter.consume("user-c", { limit: 1, windowMs: 5000 }).allowed, true);
});

test("publication upload retry skips finalized files and resumes against the same publication", async () => {
  const files = [
    { name: "cours.pdf", type: "application/pdf", size: 1024 },
    { name: "exercice.pdf", type: "application/pdf", size: 2048 }
  ];
  const completedFiles = new WeakSet();
  const signCounts = new Map();
  const uploadCounts = new Map();
  const finalizeCounts = new Map();
  const completedNames = [];
  let failSecondUpload = true;
  const request = async (path, options) => {
    const body = JSON.parse(options.body);
    if (path === "/api/staff/uploads/sign") {
      signCounts.set(body.original_name, (signCounts.get(body.original_name) || 0) + 1);
      return { upload_url: `https://storage.example/${body.original_name}`, object_path: `publication/${body.original_name}` };
    }
    if (path === "/api/staff/uploads/finalize") {
      finalizeCounts.set(body.original_name, (finalizeCounts.get(body.original_name) || 0) + 1);
      return { ok: true };
    }
    throw new Error(`Unexpected request: ${path}`);
  };
  const fetchImpl = async (url, options) => {
    const name = options.body.name;
    uploadCounts.set(name, (uploadCounts.get(name) || 0) + 1);
    if (name === "exercice.pdf" && failSecondUpload) {
      failSecondUpload = false;
      return { ok: false };
    }
    return { ok: true };
  };

  await assert.rejects(uploadPublicationFiles("publication-1", files, {
    request, fetchImpl, completedFiles, onFileComplete: (file) => completedNames.push(file.name)
  }), /exercice\.pdf/);
  assert.deepEqual(completedNames, ["cours.pdf"]);
  assert.equal(finalizeCounts.get("cours.pdf"), 1);
  await uploadPublicationFiles("publication-1", files, {
    request, fetchImpl, completedFiles, onFileComplete: (file) => completedNames.push(file.name)
  });

  assert.equal(signCounts.get("cours.pdf"), 1);
  assert.equal(uploadCounts.get("cours.pdf"), 1);
  assert.equal(finalizeCounts.get("cours.pdf"), 1);
  assert.equal(signCounts.get("exercice.pdf"), 2);
  assert.equal(uploadCounts.get("exercice.pdf"), 2);
  assert.equal(finalizeCounts.get("exercice.pdf"), 1);
  assert.deepEqual(completedNames, ["cours.pdf", "exercice.pdf"]);
});

test("publication upload retry validates unsupported files before requesting a signed URL", async () => {
  let requests = 0;
  await assert.rejects(uploadPublicationFiles("publication-1", [
    { name: "script.exe", type: "application/x-msdownload", size: 12 }
  ], {
    request: async () => { requests += 1; return {}; },
    fetchImpl: async () => ({ ok: true })
  }), /Format ou taille non autorisé/);
  assert.equal(requests, 0);
});

async function call(path, { method = "GET", headers = {}, body = "" } = {}) {
  const request = {
    method,
    url: path,
    headers: { host: "localhost:8000", ...headers },
    socket: { encrypted: false },
    async *[Symbol.asyncIterator]() { if (body) yield Buffer.from(body); }
  };
  const response = new ResponseRecorder();
  const handled = await handleSupabaseRoute(request, response, new URL(path, "http://localhost:8000"));
  return { handled, response };
}

test("public publication feed returns an explicit empty configured state when Supabase is absent", async () => {
  const oldUrl = process.env.SUPABASE_URL;
  const oldPublishable = process.env.SUPABASE_PUBLISHABLE_KEY;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_PUBLISHABLE_KEY;
  try {
    assert.equal(isSupabaseConfigured(), false);
    const { handled, response } = await call("/api/publications?locale=fr");
    assert.equal(handled, true);
    assert.equal(response.status, 200);
    assert.deepEqual(response.json(), { configured: false, items: [] });
  } finally {
    if (oldUrl === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = oldUrl;
    if (oldPublishable === undefined) delete process.env.SUPABASE_PUBLISHABLE_KEY; else process.env.SUPABASE_PUBLISHABLE_KEY = oldPublishable;
  }
});

test("public publication feed sends ISO timestamps without double encoding", async () => {
  const oldUrl = process.env.SUPABASE_URL;
  const oldPublishable = process.env.SUPABASE_PUBLISHABLE_KEY;
  const originalFetch = globalThis.fetch;
  let requestUrl;
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_PUBLISHABLE_KEY = "publishable-test-key";
  globalThis.fetch = async (input, options = {}) => {
    requestUrl = new URL(input);
    return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    const { handled, response } = await call("/api/publications?locale=fr");
    assert.equal(handled, true);
    assert.equal(response.status, 200);
    assert.equal(response.json().configured, true);
    const expiryFilter = requestUrl.searchParams.get("or");
    assert.match(expiryFilter, /expires_at\.gt\.\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/);
    assert.match(requestUrl.searchParams.get("published_at"), /^lte\.\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  } finally {
    globalThis.fetch = originalFetch;
    if (oldUrl === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = oldUrl;
    if (oldPublishable === undefined) delete process.env.SUPABASE_PUBLISHABLE_KEY; else process.env.SUPABASE_PUBLISHABLE_KEY = oldPublishable;
  }
});

test("public publication feed selects and returns the full publication body", async () => {
  const oldUrl = process.env.SUPABASE_URL;
  const oldPublishable = process.env.SUPABASE_PUBLISHABLE_KEY;
  const originalFetch = globalThis.fetch;
  let requestUrl;
  const item = { id: "3654d2da-1671-44c3-9913-3a89baa8fbde", kind: "news", title: "Rentrée", summary: "Résumé", body: "Le texte complet de la publication.", is_important: true };
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_PUBLISHABLE_KEY = "publishable-test-key";
  globalThis.fetch = async (input) => {
    requestUrl = new URL(input);
    return new Response(JSON.stringify([item]), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    const { response } = await call("/api/publications?locale=fr");
    assert.equal(response.status, 200);
    assert.match(requestUrl.searchParams.get("select"), /,body,/);
    assert.match(requestUrl.searchParams.get("select"), /,is_important,/);
    assert.equal(response.json().items[0].body, item.body);
    assert.equal(response.json().items[0].is_important, true);
  } finally {
    globalThis.fetch = originalFetch;
    if (oldUrl === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = oldUrl;
    if (oldPublishable === undefined) delete process.env.SUPABASE_PUBLISHABLE_KEY; else process.env.SUPABASE_PUBLISHABLE_KEY = oldPublishable;
  }
});

test("public publication detail returns a full published article in the requested locale", async () => {
  const oldEnv = {
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_PUBLISHABLE_KEY: process.env.SUPABASE_PUBLISHABLE_KEY,
    SUPABASE_SECRET_KEY: process.env.SUPABASE_SECRET_KEY
  };
  const originalFetch = globalThis.fetch;
  const publicationId = "33333333-3333-4333-8333-333333333333";
  const file = { id: "22222222-2222-4222-8222-222222222222", original_name: "avis.pdf", content_type: "application/pdf", size_bytes: 2048, bucket_id: "cpo-private-documents", object_path: "private/path/avis.pdf" };
  const publication = { id: publicationId, kind: "announcement", title: "School update", body: "Full published article text.", publication_files: [file] };
  let publicationQuery;
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_PUBLISHABLE_KEY = "publishable-test-key";
  process.env.SUPABASE_SECRET_KEY = "secret-test-key";
  globalThis.fetch = async (input) => {
    const url = new URL(input);
    if (url.pathname.startsWith("/storage/v1/object/sign/")) {
      return new Response(JSON.stringify({ signedURL: "/object/sign/cpo-private-documents/signed/avis.pdf?token=test" }), { status: 200 });
    }
    publicationQuery = url.searchParams;
    return new Response(JSON.stringify([publication]), { status: 200 });
  };
  try {
    const { handled, response } = await call(`/api/publications/${publicationId}?locale=en`);
    assert.equal(handled, true);
    assert.equal(response.status, 200);
    assert.deepEqual(response.json(), {
      configured: true,
      item: {
        id: publicationId,
        kind: "announcement",
        title: "School update",
        body: "Full published article text.",
        files: [{ name: file.original_name, content_type: file.content_type, size_bytes: file.size_bytes, url: "https://example.supabase.co/storage/v1/object/sign/cpo-private-documents/signed/avis.pdf?token=test" }]
      }
    });
    assert.equal("object_path" in response.json().item.files[0], false);
    assert.equal(publicationQuery.get("id"), `eq.${publicationId}`);
    assert.equal(publicationQuery.get("status"), "eq.published");
    assert.equal(publicationQuery.get("visibility"), "eq.public");
    assert.equal(publicationQuery.get("locale"), "eq.en");
    assert.match(publicationQuery.get("published_at"), /^lte\./);
    assert.match(publicationQuery.get("or"), /^\(expires_at\.is\.null,expires_at\.gt\./);
    assert.match(publicationQuery.get("select"), /,body,/);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(oldEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test("public publication detail does not reveal unavailable publications", async () => {
  const oldEnv = {
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_PUBLISHABLE_KEY: process.env.SUPABASE_PUBLISHABLE_KEY
  };
  const originalFetch = globalThis.fetch;
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_PUBLISHABLE_KEY = "publishable-test-key";
  globalThis.fetch = async () => new Response("[]", { status: 200 });
  try {
    const { response } = await call("/api/publications/33333333-3333-4333-8333-333333333333?locale=fr");
    assert.equal(response.status, 404);
    assert.deepEqual(response.json(), { error: "Publication introuvable ou non disponible." });
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(oldEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test("public attachments expose format and size with a signed URL but no storage metadata", async () => {
  const oldEnv = {
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_PUBLISHABLE_KEY: process.env.SUPABASE_PUBLISHABLE_KEY,
    SUPABASE_SECRET_KEY: process.env.SUPABASE_SECRET_KEY
  };
  const originalFetch = globalThis.fetch;
  let publicationQuery;
  const file = {
    id: "22222222-2222-4222-8222-222222222222",
    original_name: "fiche.pdf",
    content_type: "application/pdf",
    size_bytes: 1_572_864,
    bucket_id: "cpo-private-documents",
    object_path: "11111111-1111-4111-8111-111111111111/publication/fiche.pdf"
  };
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_PUBLISHABLE_KEY = "publishable-test-key";
  process.env.SUPABASE_SECRET_KEY = "secret-test-key";
  globalThis.fetch = async (input) => {
    const url = new URL(input);
    if (url.pathname === "/rest/v1/publications") {
      publicationQuery = url.searchParams;
      return new Response(JSON.stringify([{ kind: "resource", title: "Fiche", publication_files: [file] }]), { status: 200 });
    }
    if (url.pathname.startsWith("/storage/v1/object/sign/")) {
      return new Response(JSON.stringify({ signedURL: "/object/sign/cpo-private-documents/signed/fiche.pdf?token=test" }), { status: 200 });
    }
    throw new Error(`Unexpected mocked request: ${url.pathname}`);
  };
  try {
    const { response } = await call("/api/publications?kind=resource&locale=fr");
    assert.equal(response.status, 200);
    assert.match(publicationQuery.get("select"), /publication_files\([^)]*size_bytes/);
    const attachment = response.json().items[0].files[0];
    assert.equal(attachment.name, file.original_name);
    assert.equal(attachment.content_type, file.content_type);
    assert.equal(attachment.size_bytes, file.size_bytes);
    assert.equal(attachment.url, "https://example.supabase.co/storage/v1/object/sign/cpo-private-documents/signed/fiche.pdf?token=test");
    assert.equal("bucket_id" in attachment, false);
    assert.equal("object_path" in attachment, false);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(oldEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test("public publication feed supports published course and exercise resources with pagination", async () => {
  const oldUrl = process.env.SUPABASE_URL;
  const oldPublishable = process.env.SUPABASE_PUBLISHABLE_KEY;
  const originalFetch = globalThis.fetch;
  let requestUrl;
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_PUBLISHABLE_KEY = "publishable-test-key";
  globalThis.fetch = async (input) => {
    requestUrl = new URL(input);
    return new Response(JSON.stringify([{ kind: "exercise", title: "Exercice test", publication_files: [] }]), { status: 200 });
  };
  try {
    const { handled, response } = await call("/api/publications?kind=course,exercise,resource&locale=fr&limit=12&offset=12");
    assert.equal(handled, true);
    assert.equal(response.status, 200);
    assert.equal(response.json().items[0].kind, "exercise");
    assert.equal(requestUrl.searchParams.get("kind"), "in.(course,exercise,resource)");
    assert.equal(requestUrl.searchParams.get("limit"), "12");
    assert.equal(requestUrl.searchParams.get("offset"), "12");
    assert.equal(requestUrl.searchParams.get("order"), "published_at.desc,is_important.desc,id.desc");
  } finally {
    globalThis.fetch = originalFetch;
    if (oldUrl === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = oldUrl;
    if (oldPublishable === undefined) delete process.env.SUPABASE_PUBLISHABLE_KEY; else process.env.SUPABASE_PUBLISHABLE_KEY = oldPublishable;
  }
});

test("public publication search safely matches text and preserves expiry filtering", async () => {
  const oldUrl = process.env.SUPABASE_URL;
  const oldPublishable = process.env.SUPABASE_PUBLISHABLE_KEY;
  const originalFetch = globalThis.fetch;
  let requestUrl;
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_PUBLISHABLE_KEY = "publishable-test-key";
  globalThis.fetch = async (input) => {
    requestUrl = new URL(input);
    return new Response("[]", { status: 200 });
  };
  try {
    const search = 'math, (chapitre)_%* "A"';
    const { response } = await call(`/api/publications?kind=course&locale=fr&q=${encodeURIComponent(search)}`);
    assert.equal(response.status, 200);
    const filters = requestUrl.searchParams.get("and");
    assert.ok(filters.includes('math, (chapitre)\\_\\%\\* \\"A\\"'));
    assert.match(filters, /summary\.ilike\./);
    assert.match(filters, /body\.ilike\./);
    assert.match(filters, /category\.ilike\./);
    assert.match(filters, /or\(expires_at\.is\.null,expires_at\.gt\./);
    assert.equal(requestUrl.searchParams.has("or"), false);
    assert.equal(requestUrl.searchParams.get("kind"), "in.(course)");
    assert.equal(requestUrl.searchParams.get("locale"), "eq.fr");
  } finally {
    globalThis.fetch = originalFetch;
    if (oldUrl === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = oldUrl;
    if (oldPublishable === undefined) delete process.env.SUPABASE_PUBLISHABLE_KEY; else process.env.SUPABASE_PUBLISHABLE_KEY = oldPublishable;
  }
});

test("public publication search ignores whitespace and rejects overlong terms", async () => {
  const oldUrl = process.env.SUPABASE_URL;
  const oldPublishable = process.env.SUPABASE_PUBLISHABLE_KEY;
  const originalFetch = globalThis.fetch;
  let requestUrl;
  let fetchCalls = 0;
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_PUBLISHABLE_KEY = "publishable-test-key";
  globalThis.fetch = async (input) => {
    fetchCalls += 1;
    requestUrl = new URL(input);
    return new Response("[]", { status: 200 });
  };
  try {
    const whitespace = await call("/api/publications?locale=fr&q=%20%20%20");
    assert.equal(whitespace.response.status, 200);
    assert.equal(requestUrl.searchParams.has("or"), true);
    assert.equal(requestUrl.searchParams.has("and"), false);
    const callsBeforeInvalid = fetchCalls;
    const invalid = await call(`/api/publications?locale=fr&q=${"a".repeat(121)}`);
    assert.equal(invalid.response.status, 400);
    assert.equal(fetchCalls, callsBeforeInvalid);
  } finally {
    globalThis.fetch = originalFetch;
    if (oldUrl === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = oldUrl;
    if (oldPublishable === undefined) delete process.env.SUPABASE_PUBLISHABLE_KEY; else process.env.SUPABASE_PUBLISHABLE_KEY = oldPublishable;
  }
});

test("public publication pagination has a stable unique tie-breaker", async () => {
  const oldUrl = process.env.SUPABASE_URL;
  const oldPublishable = process.env.SUPABASE_PUBLISHABLE_KEY;
  const originalFetch = globalThis.fetch;
  let requestUrl;
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_PUBLISHABLE_KEY = "publishable-test-key";
  globalThis.fetch = async (input) => {
    requestUrl = new URL(input);
    return new Response("[]", { status: 200 });
  };
  try {
    const { response } = await call("/api/publications?kind=resource&locale=fr&limit=12&offset=0");
    assert.equal(response.status, 200);
    assert.equal(requestUrl.searchParams.get("order"), "published_at.desc,is_important.desc,id.desc");
  } finally {
    globalThis.fetch = originalFetch;
    if (oldUrl === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = oldUrl;
    if (oldPublishable === undefined) delete process.env.SUPABASE_PUBLISHABLE_KEY; else process.env.SUPABASE_PUBLISHABLE_KEY = oldPublishable;
  }
});

test("public publication pagination stays within server limits", async () => {
  const oldUrl = process.env.SUPABASE_URL;
  const oldPublishable = process.env.SUPABASE_PUBLISHABLE_KEY;
  const originalFetch = globalThis.fetch;
  let requestUrl;
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_PUBLISHABLE_KEY = "publishable-test-key";
  globalThis.fetch = async (input) => {
    requestUrl = new URL(input);
    return new Response("[]", { status: 200 });
  };
  try {
    const { response } = await call("/api/publications?kind=course&locale=fr&limit=999&offset=999999");
    assert.equal(response.status, 200);
    assert.equal(requestUrl.searchParams.get("limit"), "24");
    assert.equal(requestUrl.searchParams.get("offset"), "10000");
  } finally {
    globalThis.fetch = originalFetch;
    if (oldUrl === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = oldUrl;
    if (oldPublishable === undefined) delete process.env.SUPABASE_PUBLISHABLE_KEY; else process.env.SUPABASE_PUBLISHABLE_KEY = oldPublishable;
  }
});

test("public news feed supports later pages without weakening visibility filters", async () => {
  const oldUrl = process.env.SUPABASE_URL;
  const oldPublishable = process.env.SUPABASE_PUBLISHABLE_KEY;
  const originalFetch = globalThis.fetch;
  let requestUrl;
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_PUBLISHABLE_KEY = "publishable-test-key";
  globalThis.fetch = async (input) => {
    requestUrl = new URL(input);
    return new Response("[]", { status: 200 });
  };
  try {
    const { response } = await call("/api/publications?kind=news,announcement,event&locale=en&limit=7&offset=6");
    assert.equal(response.status, 200);
    assert.equal(requestUrl.searchParams.get("kind"), "in.(news,announcement,event)");
    assert.equal(requestUrl.searchParams.get("locale"), "eq.en");
    assert.equal(requestUrl.searchParams.get("limit"), "7");
    assert.equal(requestUrl.searchParams.get("offset"), "6");
    assert.equal(requestUrl.searchParams.get("status"), "eq.published");
    assert.equal(requestUrl.searchParams.get("visibility"), "eq.public");
    assert.match(requestUrl.searchParams.get("published_at"), /^lte\./);
    assert.match(requestUrl.searchParams.get("or"), /^\(expires_at\.is\.null,expires_at\.gt\./);
    assert.equal(requestUrl.searchParams.get("order"), "published_at.desc,is_important.desc,id.desc");
  } finally {
    globalThis.fetch = originalFetch;
    if (oldUrl === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = oldUrl;
    if (oldPublishable === undefined) delete process.env.SUPABASE_PUBLISHABLE_KEY; else process.env.SUPABASE_PUBLISHABLE_KEY = oldPublishable;
  }
});

test("staff publication creation accepts a valid future expiration", async () => {
  const oldEnv = {
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_PUBLISHABLE_KEY: process.env.SUPABASE_PUBLISHABLE_KEY,
    SUPABASE_SECRET_KEY: process.env.SUPABASE_SECRET_KEY
  };
  const originalFetch = globalThis.fetch;
  const userId = "11111111-1111-4111-8111-111111111111";
  let insertedBody;
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_PUBLISHABLE_KEY = "publishable-test-key";
  process.env.SUPABASE_SECRET_KEY = "secret-test-key";
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input);
    if (url.pathname === "/auth/v1/user") return new Response(JSON.stringify({ id: userId, email: "teacher@example.org" }), { status: 200 });
    if (url.pathname === "/rest/v1/profiles") return new Response(JSON.stringify([{ id: userId, role: "teacher", full_name: "Teacher", is_active: true, must_change_password: false }]), { status: 200 });
    if (url.pathname === "/rest/v1/publications" && options.method === "POST") {
      insertedBody = JSON.parse(options.body);
      return new Response(JSON.stringify([{ id: "55555555-5555-4555-8555-555555555555", ...insertedBody }]), { status: 201 });
    }
    throw new Error(`Unexpected mocked request: ${options.method || "GET"} ${url.pathname}`);
  };
  try {
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const { response } = await call("/api/staff/publications", {
      method: "POST",
      headers: { origin: "http://localhost:8000", cookie: "cpo_access=test-access" },
      body: JSON.stringify({ title: "Cours test", kind: "course", locale: "fr", status: "published", visibility: "public", expires_at: future })
    });
    assert.equal(response.status, 201);
    assert.equal(insertedBody.expires_at, future);
    assert.equal(response.json().item.expires_at, future);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(oldEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test("staff publication expiration rejects a date in the past", async () => {
  const oldEnv = {
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_PUBLISHABLE_KEY: process.env.SUPABASE_PUBLISHABLE_KEY,
    SUPABASE_SECRET_KEY: process.env.SUPABASE_SECRET_KEY
  };
  const originalFetch = globalThis.fetch;
  const userId = "11111111-1111-4111-8111-111111111111";
  let writes = 0;
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_PUBLISHABLE_KEY = "publishable-test-key";
  process.env.SUPABASE_SECRET_KEY = "secret-test-key";
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input);
    if (url.pathname === "/auth/v1/user") return new Response(JSON.stringify({ id: userId, email: "teacher@example.org" }), { status: 200 });
    if (url.pathname === "/rest/v1/profiles") return new Response(JSON.stringify([{ id: userId, role: "teacher", full_name: "Teacher", is_active: true, must_change_password: false }]), { status: 200 });
    throw new Error(`Unexpected mocked request: ${options.method || "GET"} ${url.pathname}`);
  };
  try {
    const { response } = await call("/api/staff/publications", {
      method: "POST",
      headers: { origin: "http://localhost:8000", cookie: "cpo_access=test-access" },
      body: JSON.stringify({ title: "Cours test", kind: "course", locale: "fr", status: "draft", visibility: "public", expires_at: "2020-01-01T00:00:00.000Z" })
    });
    assert.equal(response.status, 400);
    assert.equal(writes, 0);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(oldEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test("staff publication list filters drafts and expired items on the server", async () => {
  const oldEnv = {
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_PUBLISHABLE_KEY: process.env.SUPABASE_PUBLISHABLE_KEY,
    SUPABASE_SECRET_KEY: process.env.SUPABASE_SECRET_KEY
  };
  const originalFetch = globalThis.fetch;
  const userId = "11111111-1111-4111-8111-111111111111";
  const listQueries = [];
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_PUBLISHABLE_KEY = "publishable-test-key";
  process.env.SUPABASE_SECRET_KEY = "secret-test-key";
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input);
    if (url.pathname === "/auth/v1/user") return new Response(JSON.stringify({ id: userId, email: "teacher@example.org" }), { status: 200 });
    if (url.pathname === "/rest/v1/profiles") return new Response(JSON.stringify([{ id: userId, role: "teacher", full_name: "Teacher", is_active: true, must_change_password: false }]), { status: 200 });
    if (url.pathname === "/rest/v1/publications") {
      listQueries.push({ params: url.searchParams, authorization: options.headers?.Authorization });
      return new Response(JSON.stringify(Array.from({ length: 51 }, (_, index) => ({ id: `publication-${index}`, publication_files: [] }))), { status: 200 });
    }
    throw new Error(`Unexpected mocked request: ${url.pathname}`);
  };
  try {
    const headers = { cookie: "cpo_access=test-access" };
    const drafts = await call(`/api/staff/publications?state=drafts&offset=0&q=${encodeURIComponent('math, (cours)_%* "A"')}`, { headers });
    const expired = await call("/api/staff/publications?state=expired&offset=50.9&q=exam", { headers });
    const archived = await call("/api/staff/publications?state=archived", { headers });
    const bounded = await call("/api/staff/publications?state=all&offset=999999", { headers });
    const invalid = await call("/api/staff/publications?state=unknown", { headers });
    const overlong = await call(`/api/staff/publications?state=all&q=${"a".repeat(121)}`, { headers });

    assert.equal(drafts.response.status, 200);
    assert.equal(drafts.response.json().items.length, 50);
    assert.equal(drafts.response.json().hasMore, true);
    assert.equal(listQueries[0].params.get("status"), "eq.draft");
    assert.equal(listQueries[0].params.get("limit"), "51");
    assert.equal(listQueries[0].params.get("offset"), "0");
    assert.equal(listQueries[0].params.get("order"), "updated_at.desc,id.desc");
    assert.equal(listQueries[0].authorization, "Bearer test-access");
    assert.ok(listQueries[0].params.get("or").includes('math, (cours)\\_\\%\\* \\"A\\"'));
    assert.match(listQueries[0].params.get("or"), /title\.ilike\..*summary\.ilike\..*body\.ilike\./);
    assert.equal(expired.response.status, 200);
    assert.equal(listQueries[1].params.get("status"), "eq.published");
    assert.match(listQueries[1].params.get("and"), /^\(expires_at\.not\.is\.null,expires_at\.lte\./);
    assert.equal(listQueries[1].params.get("offset"), "50");
    assert.match(listQueries[1].params.get("or"), /exam/);
    assert.equal(archived.response.status, 200);
    assert.equal(listQueries[2].params.get("status"), "eq.archived");
    assert.equal(listQueries[3].params.get("offset"), "10000");
    assert.equal(invalid.response.status, 400);
    assert.equal(overlong.response.status, 400);
    assert.equal(listQueries.length, 4);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(oldEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test("administrator can publish on behalf of an active teacher only", async () => {
  const oldEnv = {
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_PUBLISHABLE_KEY: process.env.SUPABASE_PUBLISHABLE_KEY,
    SUPABASE_SECRET_KEY: process.env.SUPABASE_SECRET_KEY
  };
  const originalFetch = globalThis.fetch;
  const adminId = "11111111-1111-4111-8111-111111111111";
  const teacherId = "44444444-4444-4444-8444-444444444444";
  const inserts = [];
  let teacherIsActive = true;
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_PUBLISHABLE_KEY = "publishable-test-key";
  process.env.SUPABASE_SECRET_KEY = "secret-test-key";
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input);
    if (url.pathname === "/auth/v1/user") return new Response(JSON.stringify({ id: adminId, email: "admin@example.org" }), { status: 200 });
    if (url.pathname === "/rest/v1/profiles") {
      const id = url.searchParams.get("id");
      if (id === `eq.${adminId}`) return new Response(JSON.stringify([{ id: adminId, role: "admin", full_name: "Admin", is_active: true, must_change_password: false }]), { status: 200 });
      if (id === `eq.${teacherId}`) return new Response(JSON.stringify([{ id: teacherId, role: "teacher", is_active: teacherIsActive }]), { status: 200 });
    }
    if (url.pathname === "/rest/v1/publications" && options.method === "POST") {
      const publication = JSON.parse(options.body);
      inserts.push(publication);
      return new Response(JSON.stringify([{ id: "55555555-5555-4555-8555-555555555555", ...publication }]), { status: 201 });
    }
    if (url.pathname === "/rest/v1/audit_log" && options.method === "POST") return new Response(null, { status: 201 });
    throw new Error(`Unexpected mocked request: ${options.method || "GET"} ${url.pathname} ${url.search}`);
  };
  try {
    const headers = { origin: "http://localhost:8000", cookie: "cpo_access=test-access" };
    const body = JSON.stringify({ title: "Cours de mathématiques", kind: "course", locale: "fr", author_id: teacherId });
    const created = await call("/api/staff/publications", { method: "POST", headers, body });
    assert.equal(created.response.status, 201);
    assert.equal(created.response.json().item.author_id, teacherId);
    assert.equal(inserts.length, 1);

    teacherIsActive = false;
    const rejected = await call("/api/staff/publications", { method: "POST", headers, body });
    assert.equal(rejected.response.status, 400);
    assert.match(rejected.response.json().error, /membre actif/);
    assert.equal(inserts.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(oldEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test("administrator manages classes and subjects while teachers remain read-only", async () => {
  const oldEnv = {
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_PUBLISHABLE_KEY: process.env.SUPABASE_PUBLISHABLE_KEY,
    SUPABASE_SECRET_KEY: process.env.SUPABASE_SECRET_KEY
  };
  const originalFetch = globalThis.fetch;
  const adminId = "11111111-1111-4111-8111-111111111111";
  const classId = "33333333-3333-4333-8333-333333333333";
  const subjectId = "44444444-4444-4444-8444-444444444444";
  let role = "admin";
  const writes = [];
  const auditEvents = [];
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_PUBLISHABLE_KEY = "publishable-test-key";
  process.env.SUPABASE_SECRET_KEY = "secret-test-key";
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input);
    if (url.pathname === "/auth/v1/user") return new Response(JSON.stringify({ id: adminId, email: "staff@example.org" }), { status: 200 });
    if (url.pathname === "/rest/v1/profiles") return new Response(JSON.stringify([{ id: adminId, role, full_name: "Staff", is_active: true, must_change_password: false }]), { status: 200 });
    if (["/rest/v1/school_classes", "/rest/v1/subjects"].includes(url.pathname)) {
      writes.push({ path: url.pathname, method: options.method || "GET", body: options.body ? JSON.parse(options.body) : null, authorization: options.headers?.Authorization });
      if (options.method === "POST") return new Response(JSON.stringify([{ id: url.pathname.endsWith("school_classes") ? classId : subjectId, ...JSON.parse(options.body) }]), { status: 201 });
      if (options.method === "PATCH") return new Response(JSON.stringify([{ id: classId, is_active: false }]), { status: 200 });
      if (url.pathname.endsWith("school_classes")) return new Response(JSON.stringify([{ id: classId, name: "3e", sort_order: 2, is_active: true }]), { status: 200 });
      return new Response(JSON.stringify([{ id: subjectId, name: "Mathématiques", is_active: true }]), { status: 200 });
    }
    if (url.pathname === "/rest/v1/audit_log" && options.method === "POST") {
      auditEvents.push(JSON.parse(options.body));
      return new Response(null, { status: 201 });
    }
    throw new Error(`Unexpected mocked request: ${options.method || "GET"} ${url.pathname}`);
  };
  try {
    const headers = { origin: "http://localhost:8000", cookie: "cpo_access=test-access" };
    const metadata = await call("/api/staff/metadata", { headers: { cookie: headers.cookie } });
    assert.equal(metadata.response.status, 200);
    assert.deepEqual(metadata.response.json(), {
      classes: [{ id: classId, name: "3e", sort_order: 2, is_active: true }],
      subjects: [{ id: subjectId, name: "Mathématiques", is_active: true }]
    });

    const createdClass = await call("/api/staff/metadata/classes", {
      method: "POST", headers, body: JSON.stringify({ name: "Terminale", sort_order: 4 })
    });
    assert.equal(createdClass.response.status, 201);
    assert.deepEqual(writes.find((entry) => entry.method === "POST" && entry.path.endsWith("school_classes")).body, { name: "Terminale", is_active: true, sort_order: 4 });

    const createdSubject = await call("/api/staff/metadata/subjects", {
      method: "POST", headers, body: JSON.stringify({ name: "Physique" })
    });
    assert.equal(createdSubject.response.status, 201);

    const deactivated = await call(`/api/staff/metadata/classes/${classId}`, {
      method: "PATCH", headers, body: JSON.stringify({ is_active: false })
    });
    assert.equal(deactivated.response.status, 200);
    assert.deepEqual(writes.find((entry) => entry.method === "PATCH").body, { is_active: false });
    assert.equal(auditEvents.length, 3);

    role = "teacher";
    const denied = await call("/api/staff/metadata/subjects", {
      method: "POST", headers, body: JSON.stringify({ name: "Chimie" })
    });
    assert.equal(denied.response.status, 403);
    assert.equal(writes.filter((entry) => entry.method === "POST").length, 2);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(oldEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test("administrator can read and update publication and upload limits", async () => {
  const oldEnv = {
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_PUBLISHABLE_KEY: process.env.SUPABASE_PUBLISHABLE_KEY,
    SUPABASE_SECRET_KEY: process.env.SUPABASE_SECRET_KEY
  };
  const originalFetch = globalThis.fetch;
  const userId = "11111111-1111-4111-8111-111111111111";
  const settingsCalls = [];
  let auditEvent;
  const settingValues = new Map([
    ["teacher_active_publication_limit", 40],
    ["max_upload_size_bytes", 100 * 1024 * 1024]
  ]);
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_PUBLISHABLE_KEY = "publishable-test-key";
  process.env.SUPABASE_SECRET_KEY = "secret-test-key";
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input);
    if (url.pathname === "/auth/v1/user") return new Response(JSON.stringify({ id: userId, email: "admin@example.org" }), { status: 200 });
    if (url.pathname === "/rest/v1/profiles") return new Response(JSON.stringify([{ id: userId, role: "admin", full_name: "Admin", is_active: true, must_change_password: false }]), { status: 200 });
    if (url.pathname === "/rest/v1/portal_settings") {
      settingsCalls.push({ url, options });
      if (options.method === "PATCH") {
        const body = JSON.parse(options.body);
        settingValues.set(url.searchParams.get("setting_key").slice(3), body.setting_value);
        return new Response(JSON.stringify([{ setting_value: body.setting_value }]), { status: 200 });
      }
      const keyFilter = url.searchParams.get("setting_key");
      const keys = keyFilter.startsWith("in.")
        ? keyFilter.slice(4, -1).split(",")
        : [keyFilter.slice(3)];
      return new Response(JSON.stringify(keys.filter((key) => settingValues.has(key)).map((setting_key) => ({ setting_key, setting_value: settingValues.get(setting_key) }))), { status: 200 });
    }
    if (url.pathname === "/rest/v1/audit_log" && options.method === "POST") {
      auditEvent = JSON.parse(options.body);
      return new Response(null, { status: 201 });
    }
    throw new Error(`Unexpected mocked request: ${options.method || "GET"} ${url.pathname}`);
  };
  try {
    const headers = { cookie: "cpo_access=test-access" };
    const read = await call("/api/staff/settings", { headers });
    assert.equal(read.response.status, 200);
    assert.deepEqual(read.response.json(), { teacher_active_publication_limit: 40, max_upload_size_bytes: 100 * 1024 * 1024 });
    assert.equal(settingsCalls[0].options.headers.Authorization, "Bearer test-access");

    const invalid = await call("/api/staff/settings", {
      method: "PATCH",
      headers: { ...headers, origin: "http://localhost:8000" },
      body: JSON.stringify({ teacher_active_publication_limit: 0 })
    });
    assert.equal(invalid.response.status, 400);
    assert.equal(settingsCalls.length, 1);

    const crossOrigin = await call("/api/staff/settings", {
      method: "PATCH",
      headers: { ...headers, origin: "https://attacker.example" },
      body: JSON.stringify({ teacher_active_publication_limit: 75 })
    });
    assert.equal(crossOrigin.response.status, 403);
    assert.equal(settingsCalls.length, 1);

    const update = await call("/api/staff/settings", {
      method: "PATCH",
      headers: { ...headers, origin: "http://localhost:8000" },
      body: JSON.stringify({ teacher_active_publication_limit: 75 })
    });
    assert.equal(update.response.status, 200);
    assert.deepEqual(update.response.json(), { teacher_active_publication_limit: 75 });
    const patch = settingsCalls.find(({ options }) => options.method === "PATCH");
    assert.deepEqual(JSON.parse(patch.options.body), { setting_value: 75, updated_by: userId });
    assert.equal(patch.options.headers.Authorization, "Bearer test-access");
    assert.deepEqual(auditEvent.metadata, { previous_value: 40, value: 75 });
    assert.equal(settingValues.get("teacher_active_publication_limit"), 75);

    const uploadSizeUpdate = await call("/api/staff/settings", {
      method: "PATCH",
      headers: { ...headers, origin: "http://localhost:8000" },
      body: JSON.stringify({ max_upload_size_mib: 250 })
    });
    assert.equal(uploadSizeUpdate.response.status, 200);
    assert.deepEqual(uploadSizeUpdate.response.json(), { max_upload_size_bytes: 250 * 1024 * 1024 });
    assert.equal(settingValues.get("max_upload_size_bytes"), 250 * 1024 * 1024);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(oldEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test("administrator storage usage endpoint returns safe aggregates and denies teachers", async () => {
  const oldEnv = {
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_PUBLISHABLE_KEY: process.env.SUPABASE_PUBLISHABLE_KEY,
    SUPABASE_SECRET_KEY: process.env.SUPABASE_SECRET_KEY
  };
  const originalFetch = globalThis.fetch;
  const userId = "11111111-1111-4111-8111-111111111111";
  const usage = {
    buckets: [
      { bucket_id: "cpo-public", object_count: 2, used_bytes: "18432" },
      { bucket_id: "cpo-private-documents", object_count: 3, used_bytes: "98304" },
      { bucket_id: "unexpected", object_count: 8, used_bytes: "500000" }
    ],
    largest_files: [
      { bucket_id: "cpo-private-documents", name: "Cours.pdf", size_bytes: "81920", created_at: "2026-11-12T10:00:00Z", object_path: "private/secret/path" },
      { bucket_id: "unexpected", name: "ignored.exe", size_bytes: "999999", object_path: "outside/path" }
    ]
  };
  let role = "admin";
  let rpcRequest;
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_PUBLISHABLE_KEY = "publishable-test-key";
  process.env.SUPABASE_SECRET_KEY = "secret-test-key";
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input);
    if (url.pathname === "/auth/v1/user") return new Response(JSON.stringify({ id: userId, email: "staff@example.org" }), { status: 200 });
    if (url.pathname === "/rest/v1/profiles") return new Response(JSON.stringify([{ id: userId, role, full_name: "Staff", is_active: true, must_change_password: false }]), { status: 200 });
    if (url.pathname === "/rest/v1/rpc/cpo_storage_usage") {
      rpcRequest = { method: options.method, authorization: options.headers?.Authorization, body: JSON.parse(options.body) };
      return new Response(JSON.stringify(usage), { status: 200 });
    }
    throw new Error(`Unexpected mocked request: ${options.method || "GET"} ${url.pathname}`);
  };
  try {
    const headers = { cookie: "cpo_access=test-access" };
    const admin = await call("/api/staff/storage", { headers });
    assert.equal(admin.response.status, 200);
    assert.deepEqual(admin.response.json(), {
      buckets: [
        { bucket_id: "cpo-public", object_count: 2, used_bytes: "18432" },
        { bucket_id: "cpo-private-documents", object_count: 3, used_bytes: "98304" }
      ],
      largest_files: [{ bucket_id: "cpo-private-documents", name: "Cours.pdf", size_bytes: "81920", created_at: "2026-11-12T10:00:00Z" }]
    });
    assert.deepEqual(rpcRequest, { method: "POST", authorization: "Bearer secret-test-key", body: {} });
    assert.doesNotMatch(JSON.stringify(admin.response.json()), /object_path|private\/secret/);

    role = "teacher";
    rpcRequest = null;
    const teacher = await call("/api/staff/storage", { headers });
    assert.equal(teacher.response.status, 403);
    assert.equal(rpcRequest, null);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(oldEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test("teacher can read upload settings but cannot update administrator settings", async () => {
  const oldEnv = {
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_PUBLISHABLE_KEY: process.env.SUPABASE_PUBLISHABLE_KEY,
    SUPABASE_SECRET_KEY: process.env.SUPABASE_SECRET_KEY
  };
  const originalFetch = globalThis.fetch;
  const userId = "11111111-1111-4111-8111-111111111111";
  let settingsRequests = 0;
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_PUBLISHABLE_KEY = "publishable-test-key";
  process.env.SUPABASE_SECRET_KEY = "secret-test-key";
  globalThis.fetch = async (input) => {
    const url = new URL(input);
    if (url.pathname === "/auth/v1/user") return new Response(JSON.stringify({ id: userId, email: "teacher@example.org" }), { status: 200 });
    if (url.pathname === "/rest/v1/profiles") return new Response(JSON.stringify([{ id: userId, role: "teacher", full_name: "Teacher", is_active: true, must_change_password: false }]), { status: 200 });
    if (url.pathname === "/rest/v1/portal_settings") {
      settingsRequests += 1;
      return new Response(JSON.stringify([{ setting_key: "max_upload_size_bytes", setting_value: 100 * 1024 * 1024 }]), { status: 200 });
    }
    throw new Error(`Unexpected mocked request: ${url.pathname}`);
  };
  try {
    const headers = { cookie: "cpo_access=test-access" };
    const read = await call("/api/staff/settings", { headers });
    const update = await call("/api/staff/settings", {
      method: "PATCH",
      headers: { ...headers, origin: "http://localhost:8000" },
      body: JSON.stringify({ teacher_active_publication_limit: 75 })
    });
    assert.equal(read.response.status, 200);
    assert.deepEqual(read.response.json(), { max_upload_size_bytes: 100 * 1024 * 1024 });
    assert.equal(update.response.status, 403);
    assert.equal(settingsRequests, 1);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(oldEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test("teacher settings expose the upload cap but not the administrator publication quota", async () => {
  const oldEnv = {
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_PUBLISHABLE_KEY: process.env.SUPABASE_PUBLISHABLE_KEY,
    SUPABASE_SECRET_KEY: process.env.SUPABASE_SECRET_KEY
  };
  const originalFetch = globalThis.fetch;
  const userId = "11111111-1111-4111-8111-111111111111";
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_PUBLISHABLE_KEY = "publishable-test-key";
  process.env.SUPABASE_SECRET_KEY = "secret-test-key";
  globalThis.fetch = async (input) => {
    const url = new URL(input);
    if (url.pathname === "/auth/v1/user") return new Response(JSON.stringify({ id: userId, email: "teacher@example.org" }), { status: 200 });
    if (url.pathname === "/rest/v1/profiles") return new Response(JSON.stringify([{ id: userId, role: "teacher", full_name: "Teacher", is_active: true, must_change_password: false }]), { status: 200 });
    if (url.pathname === "/rest/v1/portal_settings") return new Response(JSON.stringify([{ setting_key: "max_upload_size_bytes", setting_value: 100 * 1024 * 1024 }]), { status: 200 });
    throw new Error(`Unexpected mocked request: ${url.pathname}`);
  };
  try {
    const { response } = await call("/api/staff/settings", { headers: { cookie: "cpo_access=test-access" } });
    assert.equal(response.status, 200);
    assert.deepEqual(response.json(), { max_upload_size_bytes: 100 * 1024 * 1024 });
    assert.equal("teacher_active_publication_limit" in response.json(), false);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(oldEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test("upload signing uses the configured limit and rejects an oversized file", async () => {
  const oldEnv = {
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_PUBLISHABLE_KEY: process.env.SUPABASE_PUBLISHABLE_KEY,
    SUPABASE_SECRET_KEY: process.env.SUPABASE_SECRET_KEY
  };
  const originalFetch = globalThis.fetch;
  const userId = "11111111-1111-4111-8111-111111111111";
  const publicationId = "33333333-3333-4333-8333-333333333333";
  let signedUrlRequests = 0;
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_PUBLISHABLE_KEY = "publishable-test-key";
  process.env.SUPABASE_SECRET_KEY = "secret-test-key";
  globalThis.fetch = async (input) => {
    const url = new URL(input);
    if (url.pathname === "/auth/v1/user") return new Response(JSON.stringify({ id: userId, email: "teacher@example.org" }), { status: 200 });
    if (url.pathname === "/rest/v1/profiles") return new Response(JSON.stringify([{ id: userId, role: "teacher", full_name: "Teacher", is_active: true, must_change_password: false }]), { status: 200 });
    if (url.pathname === "/rest/v1/portal_settings") return new Response(JSON.stringify([{ setting_value: 10 * 1024 * 1024 }]), { status: 200 });
    if (url.pathname === "/rest/v1/publications") return new Response(JSON.stringify([{ id: publicationId, author_id: userId, status: "draft", visibility: "private" }]), { status: 200 });
    if (url.pathname.includes("/storage/v1/object/upload/sign/")) signedUrlRequests += 1;
    throw new Error(`Unexpected mocked request: ${url.pathname}`);
  };
  try {
    const { response } = await call("/api/staff/uploads/sign", {
      method: "POST",
      headers: { origin: "http://localhost:8000", cookie: "cpo_access=test-access" },
      body: JSON.stringify({ publication_id: publicationId, original_name: "cours.pdf", content_type: "application/pdf", size_bytes: 10 * 1024 * 1024 + 1 })
    });
    assert.equal(response.status, 400);
    assert.match(response.json().error, /10 Mo/);
    assert.equal(signedUrlRequests, 0);
    const unsupported = await call("/api/staff/uploads/sign", {
      method: "POST",
      headers: { origin: "http://localhost:8000", cookie: "cpo_access=test-access" },
      body: JSON.stringify({ publication_id: publicationId, original_name: "image.webp", content_type: "image/webp", size_bytes: 123 })
    });
    assert.equal(unsupported.response.status, 400);
    assert.equal(signedUrlRequests, 0);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(oldEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test("teacher publication quota rejection returns a recoverable conflict", async () => {
  const oldEnv = {
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_PUBLISHABLE_KEY: process.env.SUPABASE_PUBLISHABLE_KEY,
    SUPABASE_SECRET_KEY: process.env.SUPABASE_SECRET_KEY
  };
  const originalFetch = globalThis.fetch;
  const userId = "11111111-1111-4111-8111-111111111111";
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_PUBLISHABLE_KEY = "publishable-test-key";
  process.env.SUPABASE_SECRET_KEY = "secret-test-key";
  globalThis.fetch = async (input) => {
    const url = new URL(input);
    if (url.pathname === "/auth/v1/user") return new Response(JSON.stringify({ id: userId, email: "teacher@example.org" }), { status: 200 });
    if (url.pathname === "/rest/v1/profiles") return new Response(JSON.stringify([{ id: userId, role: "teacher", full_name: "Teacher", is_active: true, must_change_password: false }]), { status: 200 });
    if (url.pathname === "/rest/v1/publications") return new Response(JSON.stringify({ code: "23514", message: "CPO_TEACHER_PUBLICATION_LIMIT_REACHED" }), { status: 400 });
    throw new Error(`Unexpected mocked request: ${url.pathname}`);
  };
  try {
    const { response } = await call("/api/staff/publications", {
      method: "POST",
      headers: { origin: "http://localhost:8000", cookie: "cpo_access=test-access" },
      body: JSON.stringify({ title: "Cours test", kind: "course", locale: "fr" })
    });
    assert.equal(response.status, 409);
    assert.match(response.json().error, /Archivez un contenu/);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(oldEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test("restoring an archived publication as a draft keeps its attachments private", async () => {
  const oldEnv = {
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_PUBLISHABLE_KEY: process.env.SUPABASE_PUBLISHABLE_KEY,
    SUPABASE_SECRET_KEY: process.env.SUPABASE_SECRET_KEY
  };
  const originalFetch = globalThis.fetch;
  const userId = "11111111-1111-4111-8111-111111111111";
  const publicationId = "33333333-3333-4333-8333-333333333333";
  const requests = [];
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_PUBLISHABLE_KEY = "publishable-test-key";
  process.env.SUPABASE_SECRET_KEY = "secret-test-key";
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input);
    requests.push({ url, options });
    if (url.pathname === "/auth/v1/user") return new Response(JSON.stringify({ id: userId, email: "teacher@example.org" }), { status: 200 });
    if (url.pathname === "/rest/v1/profiles") return new Response(JSON.stringify([{ id: userId, role: "teacher", full_name: "Teacher", is_active: true, must_change_password: false }]), { status: 200 });
    if (url.pathname === "/rest/v1/publications" && options.method === "PATCH") {
      assert.deepEqual(JSON.parse(options.body), { status: "draft" });
      return new Response(JSON.stringify([{ id: publicationId, status: "draft", visibility: "public", locale: "fr", kind: "course" }]), { status: 200 });
    }
    if (url.pathname === "/rest/v1/publication_files" && options.method === "PATCH") return new Response(null, { status: 204 });
    if (url.pathname === "/rest/v1/audit_log" && options.method === "POST") return new Response(null, { status: 201 });
    throw new Error(`Unexpected mocked request: ${options.method || "GET"} ${url.pathname}`);
  };
  try {
    const { response } = await call(`/api/staff/publications/${publicationId}`, {
      method: "PATCH",
      headers: { origin: "http://localhost:8000", cookie: "cpo_access=test-access" },
      body: JSON.stringify({ status: "draft" })
    });
    assert.equal(response.status, 200);
    assert.equal(response.json().item.status, "draft");
    const filesSync = requests.find(({ url, options }) => url.pathname === "/rest/v1/publication_files" && options.method === "PATCH");
    assert.deepEqual(JSON.parse(filesSync.options.body), { is_public: false });
    assert.equal(filesSync.options.headers.Authorization, "Bearer test-access");
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(oldEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test("admin can delete an attachment and its private storage object", async () => {
  const oldEnv = {
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_PUBLISHABLE_KEY: process.env.SUPABASE_PUBLISHABLE_KEY,
    SUPABASE_SECRET_KEY: process.env.SUPABASE_SECRET_KEY
  };
  const originalFetch = globalThis.fetch;
  const userId = "11111111-1111-4111-8111-111111111111";
  const fileId = "22222222-2222-4222-8222-222222222222";
  const publicationId = "33333333-3333-4333-8333-333333333333";
  const objectPath = `${userId}/${publicationId}/file.pdf`;
  const calls = [];
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_PUBLISHABLE_KEY = "publishable-test-key";
  process.env.SUPABASE_SECRET_KEY = "secret-test-key";
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input);
    calls.push({ url, method: options.method || "GET" });
    if (url.pathname === "/auth/v1/user") return new Response(JSON.stringify({ id: userId, email: "admin@example.org" }), { status: 200 });
    if (url.pathname === "/rest/v1/profiles") return new Response(JSON.stringify([{ id: userId, role: "admin", full_name: "Admin", is_active: true, must_change_password: false }]), { status: 200 });
    if (url.pathname === "/rest/v1/publication_files" && options.method === "GET") return new Response(JSON.stringify([{ id: fileId, publication_id: publicationId, bucket_id: "cpo-private-documents", object_path: objectPath }]), { status: 200 });
    if (url.pathname === "/rest/v1/publications") return new Response(JSON.stringify([{ id: publicationId, author_id: userId }]), { status: 200 });
    if (url.pathname === `/storage/v1/object/cpo-private-documents/${objectPath}` && options.method === "DELETE") return new Response(null, { status: 200 });
    if (url.pathname === "/rest/v1/publication_files" && options.method === "DELETE") return new Response(JSON.stringify([{ id: fileId }]), { status: 200 });
    if (url.pathname === "/rest/v1/audit_log" && options.method === "POST") return new Response(null, { status: 201 });
    throw new Error(`Unexpected mocked request: ${options.method || "GET"} ${url.pathname}`);
  };
  try {
    const { handled, response } = await call(`/api/staff/publication-files/${fileId}`, {
      method: "DELETE",
      headers: { origin: "http://localhost:8000", cookie: "cpo_access=test-access" }
    });
    assert.equal(handled, true);
    assert.equal(response.status, 200);
    assert.deepEqual(response.json(), { ok: true });
    assert.ok(calls.some(({ url, method }) => url.pathname.startsWith("/storage/v1/object/") && method === "DELETE"));
    assert.ok(calls.some(({ url, method }) => url.pathname === "/rest/v1/publication_files" && method === "DELETE"));
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(oldEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test("administrator can read the audit log without requesting private result fields", async () => {
  const oldEnv = {
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_PUBLISHABLE_KEY: process.env.SUPABASE_PUBLISHABLE_KEY,
    SUPABASE_SECRET_KEY: process.env.SUPABASE_SECRET_KEY
  };
  const originalFetch = globalThis.fetch;
  const userId = "11111111-1111-4111-8111-111111111111";
  const event = { id: 1, actor_id: userId, action: "publication.created", target_type: "publication", target_id: "public-id", created_at: "2026-11-09T10:00:00Z" };
  let auditSelect;
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_PUBLISHABLE_KEY = "publishable-test-key";
  process.env.SUPABASE_SECRET_KEY = "secret-test-key";
  globalThis.fetch = async (input) => {
    const url = new URL(input);
    if (url.pathname === "/auth/v1/user") return new Response(JSON.stringify({ id: userId, email: "admin@example.org" }), { status: 200 });
    if (url.pathname === "/rest/v1/profiles") return new Response(JSON.stringify([{ id: userId, role: "admin", full_name: "Admin", is_active: true, must_change_password: false }]), { status: 200 });
    if (url.pathname === "/rest/v1/audit_log") {
      auditSelect = url.searchParams.get("select");
      return new Response(JSON.stringify([event]), { status: 200 });
    }
    throw new Error(`Unexpected mocked request: ${url.pathname}`);
  };
  try {
    const { handled, response } = await call("/api/staff/audit", { headers: { cookie: "cpo_access=test-access" } });
    assert.equal(handled, true);
    assert.equal(response.status, 200);
    assert.deepEqual(response.json(), { events: [event] });
    assert.doesNotMatch(auditSelect, /student_name|result_value|student_identifier/);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(oldEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test("teacher cannot delete an attachment on a publication owned by another user", async () => {
  const oldEnv = {
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_PUBLISHABLE_KEY: process.env.SUPABASE_PUBLISHABLE_KEY,
    SUPABASE_SECRET_KEY: process.env.SUPABASE_SECRET_KEY
  };
  const originalFetch = globalThis.fetch;
  const userId = "11111111-1111-4111-8111-111111111111";
  const ownerId = "44444444-4444-4444-8444-444444444444";
  const fileId = "22222222-2222-4222-8222-222222222222";
  const publicationId = "33333333-3333-4333-8333-333333333333";
  const calls = [];
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_PUBLISHABLE_KEY = "publishable-test-key";
  process.env.SUPABASE_SECRET_KEY = "secret-test-key";
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input);
    calls.push({ url, method: options.method || "GET" });
    if (url.pathname === "/auth/v1/user") return new Response(JSON.stringify({ id: userId, email: "teacher@example.org" }), { status: 200 });
    if (url.pathname === "/rest/v1/profiles") return new Response(JSON.stringify([{ id: userId, role: "teacher", full_name: "Teacher", is_active: true, must_change_password: false }]), { status: 200 });
    if (url.pathname === "/rest/v1/publication_files") return new Response(JSON.stringify([{ id: fileId, publication_id: publicationId, bucket_id: "cpo-private-documents", object_path: `${userId}/${publicationId}/file.pdf` }]), { status: 200 });
    if (url.pathname === "/rest/v1/publications") return new Response(JSON.stringify([{ id: publicationId, author_id: ownerId }]), { status: 200 });
    throw new Error(`Unexpected mocked request: ${options.method || "GET"} ${url.pathname}`);
  };
  try {
    const { response } = await call(`/api/staff/publication-files/${fileId}`, {
      method: "DELETE",
      headers: { origin: "http://localhost:8000", cookie: "cpo_access=test-access" }
    });
    assert.equal(response.status, 404);
    assert.equal(calls.some(({ url }) => url.pathname.startsWith("/storage/v1/object/")), false);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(oldEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test("staff session is not authenticated when database settings are absent", async () => {
  const oldUrl = process.env.SUPABASE_URL;
  const oldPublishable = process.env.SUPABASE_PUBLISHABLE_KEY;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_PUBLISHABLE_KEY;
  try {
    const { handled, response } = await call("/api/staff/session");
    assert.equal(handled, true);
    assert.equal(response.status, 200);
    assert.deepEqual(response.json(), { configured: false, authenticated: false });
  } finally {
    if (oldUrl === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = oldUrl;
    if (oldPublishable === undefined) delete process.env.SUPABASE_PUBLISHABLE_KEY; else process.env.SUPABASE_PUBLISHABLE_KEY = oldPublishable;
  }
});

test("cross-origin staff login is rejected before contacting Supabase", async () => {
  const oldUrl = process.env.SUPABASE_URL;
  const oldPublishable = process.env.SUPABASE_PUBLISHABLE_KEY;
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_PUBLISHABLE_KEY = "publishable-test-key";
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => { requests += 1; throw new Error("fetch should not run"); };
  try {
    const { handled, response } = await call("/api/staff/login", {
      method: "POST",
      headers: { origin: "https://attacker.example" },
      body: JSON.stringify({ email: "teacher@example.org", password: "not-a-real-password" })
    });
    assert.equal(handled, true);
    assert.equal(response.status, 403);
    assert.equal(requests, 0);
  } finally {
    globalThis.fetch = originalFetch;
    if (oldUrl === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = oldUrl;
    if (oldPublishable === undefined) delete process.env.SUPABASE_PUBLISHABLE_KEY; else process.env.SUPABASE_PUBLISHABLE_KEY = oldPublishable;
  }
});

test("staff login limits repeated attempts for the same identifier", async () => {
  const oldEnv = {
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_PUBLISHABLE_KEY: process.env.SUPABASE_PUBLISHABLE_KEY,
    SUPABASE_SECRET_KEY: process.env.SUPABASE_SECRET_KEY
  };
  const originalFetch = globalThis.fetch;
  const identifier = `unknown-${Date.now()}-${Math.random()}`;
  let upstreamRequests = 0;
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_PUBLISHABLE_KEY = "publishable-test-key";
  process.env.SUPABASE_SECRET_KEY = "secret-test-key";
  globalThis.fetch = async () => {
    upstreamRequests += 1;
    return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const { response } = await call("/api/staff/login", {
        method: "POST",
        headers: { origin: "http://localhost:8000" },
        body: JSON.stringify({ identifier, password: "invalid-password" })
      });
      assert.equal(response.status, 401);
    }
    const callsBeforeBlockedAttempt = upstreamRequests;
    const { response } = await call("/api/staff/login", {
      method: "POST",
      headers: { origin: "http://localhost:8000" },
      body: JSON.stringify({ identifier, password: "invalid-password" })
    });
    assert.equal(response.status, 429);
    assert.equal(response.headers["Retry-After"], "900");
    assert.equal(upstreamRequests, callsBeforeBlockedAttempt);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(oldEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
