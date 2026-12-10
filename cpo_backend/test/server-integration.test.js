import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

async function availablePort() {
  const server = createServer();
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

test("server routes pages, publications and unauthenticated staff safely", async (t) => {
  const port = await availablePort();
  const url = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [fileURLToPath(new URL("../server.js", import.meta.url))], {
    cwd: tmpdir(),
    env: { ...process.env, PORT: String(port), APP_URL: url, SUPABASE_URL: "", SUPABASE_PUBLISHABLE_KEY: "", SUPABASE_ANON_KEY: "", SUPABASE_SECRET_KEY: "", SUPABASE_SERVICE_ROLE_KEY: "" },
    stdio: ["ignore", "pipe", "pipe"]
  });
  t.after(() => child.kill());
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Server failed to start")), 10000);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("exit", (code) => { clearTimeout(timer); reject(new Error(`Server exited: ${code}`)); });
    child.stdout.on("data", (data) => {
      if (data.toString().includes("CPO server running")) { clearTimeout(timer); resolve(); }
    });
  });
  const home = await fetch(`${url}/?source=test`);
  assert.equal(home.status, 200);
  assert.match(home.headers.get("content-type"), /text\/html/);
  assert.equal(home.headers.get("x-content-type-options"), "nosniff");
  assert.equal(home.headers.get("x-frame-options"), "DENY");
  assert.match(home.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  assert.match(home.headers.get("strict-transport-security"), /max-age=31536000/);
  const canonicalRedirect = await fetch(`${url}/admissions.html?source=google`, { headers: { "x-forwarded-host": "cpoedu.org" }, redirect: "manual" });
  assert.equal(canonicalRedirect.status, 301);
  assert.equal(canonicalRedirect.headers.get("location"), "https://www.cpoedu.org/admissions.html?source=google");
  assert.equal((await fetch(`${url}/.env`)).status, 404);
  assert.equal((await fetch(`${url}/images/.hidden`)).status, 404);
  const health = await (await fetch(`${url}/api/health`)).json();
  assert.equal(health.status, "ok");
  assert.equal(health.supabaseConfigured, false);
  const publications = await (await fetch(`${url}/api/publications?kind=news&locale=fr`)).json();
  assert.equal(publications.configured, false);
  assert.deepEqual(publications.items, []);
  const session = await (await fetch(`${url}/api/staff/session`)).json();
  assert.equal(session.authenticated, false);
  const contact = await fetch(`${url}/api/contact`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "", email: "", message: "" }) });
  assert.equal(contact.status, 400);
  assert.equal((await fetch(`${url}/publication.html`)).status, 200);
  const portrait = await fetch(`${url}/images/fondateur.JPG`);
  assert.equal(portrait.status, 200);
  assert.equal(portrait.headers.get("content-type"), "image/jpeg");
});
