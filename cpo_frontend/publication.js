const article = document.querySelector("[data-publication-article]");
const loading = document.querySelector("[data-publication-loading]");
const state = document.querySelector("[data-publication-state]");
const stateTitle = document.querySelector("[data-publication-state-title]");
const stateCopy = document.querySelector("[data-publication-state-copy]");
const retry = document.querySelector("[data-publication-retry]");
const page = document.querySelector("[data-publication-view]");
const query = new URLSearchParams(window.location.search);
const publicationId = query.get("id") || "";
const requestedLocale = query.get("locale") === "en" ? "en" : "fr";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
let displayedItem = null;
let displayedState = null;
const typeLabels = {
  news: { fr: "Actualité", en: "News" },
  announcement: { fr: "Annonce", en: "Announcement" },
  event: { fr: "Événement", en: "Event" },
  course: { fr: "Cours", en: "Course" },
  exercise: { fr: "Exercice", en: "Exercise" },
  resource: { fr: "Document", en: "Document" }
};

function t(key) {
  const language = document.documentElement.lang === "en" ? "en" : "fr";
  return window.CPO_TRANSLATIONS?.[language]?.[key] || key;
}

function getUiLanguage() {
  return document.documentElement.lang === "en" ? "en" : "fr";
}

function showState(kind, { retryable = false } = {}) {
  displayedItem = null;
  displayedState = { kind, retryable };
  const key = kind === "notFound" ? "publication.notFound" : kind === "unavailable" ? "publication.unavailable" : "publication.error";
  loading.hidden = true;
  article.hidden = true;
  state.hidden = false;
  stateTitle.textContent = t(`${key}.title`);
  stateCopy.textContent = t(`${key}.copy`);
  retry.hidden = !retryable;
  page.setAttribute("aria-busy", "false");
}

function dateLabel(value) {
  const date = new Date(value);
  if (!value || Number.isNaN(date.getTime())) return "";
  const locale = getUiLanguage() === "en" ? "en-GB" : "fr-FR";
  return new Intl.DateTimeFormat(locale, { dateStyle: "long", timeStyle: "short" }).format(date);
}

function renderPublication(item) {
  displayedItem = item;
  displayedState = null;
  const language = getUiLanguage();
  const contentLocale = item.locale === "en" ? "en" : "fr";
  window.CPO_APPEND_PUBLICATION_IMAGES(article, item, item.title || "Publication", "publication-detail-images");
  const meta = document.querySelector("[data-publication-meta]");
  const important = document.querySelector("[data-publication-important]");
  const title = document.querySelector("[data-publication-title]");
  const summary = document.querySelector("[data-publication-summary]");
  const body = document.querySelector("[data-publication-body]");
  const files = document.querySelector("[data-publication-files]");
  const category = typeof item.category === "string" ? item.category.trim() : "";
  meta.textContent = [typeLabels[item.kind]?.[language] || (language === "en" ? "Publication" : "Publication"), category, dateLabel(item.published_at), t(`publication.language.${contentLocale}`)].filter(Boolean).join(" · ");
  title.textContent = item.title || "";
  summary.textContent = item.summary || "";
  summary.hidden = !item.summary?.trim();
  body.textContent = item.body || "";
  body.hidden = !item.body?.trim();
  article.lang = contentLocale;
  const back = document.querySelector("[data-publication-back]");
  const isResource = ["course", "exercise", "resource"].includes(item.kind);
  back.href = isResource ? "resources.html" : "index.html#actualites";
  back.textContent = t(isResource ? "publication.backResources" : "publication.back");
  files.replaceChildren();
  important.textContent = t("resources.important");
  important.hidden = item.is_important !== true;
  for (const file of item.files || []) {
    if (!file.url) continue;
    const link = document.createElement("a");
    link.className = "button button-dark publication-file";
    link.href = file.url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.append(document.createTextNode(`${t("resources.download")}: ${file.name || (language === "en" ? "File" : "Fichier")} ↗`));
    const details = document.createElement("small");
    details.className = "attachment-details";
    details.textContent = window.CPO_ATTACHMENT_DETAILS?.(file, language) || "";
    link.append(details);
    files.append(link);
  }
  document.title = `${item.title || (language === "en" ? "Publication" : "Publication")} | CPO`;
  document.querySelector("[data-publication-description]").setAttribute("content", item.summary || item.title || "Publication du Collège Privé de l'Ouest.");
  loading.hidden = true;
  state.hidden = true;
  article.hidden = false;
  page.setAttribute("aria-busy", "false");
}

async function loadPublication() {
  if (!UUID_PATTERN.test(publicationId)) {
    showState("notFound");
    return;
  }
  loading.hidden = false;
  state.hidden = true;
  article.hidden = true;
  page.setAttribute("aria-busy", "true");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);
  try {
    const response = await fetch(`/api/publications/${encodeURIComponent(publicationId)}?locale=${requestedLocale}`, {
      headers: { Accept: "application/json" },
      cache: "no-store",
      signal: controller.signal
    });
    if (response.status === 404) {
      showState("notFound");
      return;
    }
    if (!response.ok) throw new Error("Publication unavailable");
    const payload = await response.json();
    if (payload.configured === false) {
      showState("unavailable");
      return;
    }
    if (!payload.item) {
      showState("notFound");
      return;
    }
    renderPublication(payload.item);
  } catch {
    showState("error", { retryable: true });
  } finally {
    clearTimeout(timeout);
  }
}

retry.addEventListener("click", loadPublication);
document.querySelector("[data-language-toggle]")?.addEventListener("click", () => {
  if (displayedItem) renderPublication(displayedItem);
  else if (displayedState) showState(displayedState.kind, { retryable: displayedState.retryable });
});
loadPublication();
