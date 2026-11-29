/**
 * apkmody JSON API — native Cloudflare Worker
 *
 * No Python, FastAPI, Pyodide, OpenTelemetry, or third-party dependencies.
 *
 * Routes:
 *   GET /api/search?q=&page=&type=all|apps|games
 *   GET /api/app/:slug?kind=apps|games
 *   GET /api/app/:slug/downloads?kind=apps|games
 *   GET /api/app/:slug/images?kind=apps|games
 *   GET /api/download/:slug/:index?kind=apps|games&refresh=true
 *   GET /healthz
 */

const DEFAULT_BASE = "https://apkmody.com";
const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_CACHE_TTL = 120;
const MAX_CACHE_ENTRIES = 400;

const UA =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

const ALLOWED_HOSTS = new Set([
  "s1.1phut.io",
  "s2.1phut.io",
  "download.apkmody.dev",
  "download.apkmody.cc",
]);

const LABELS = new Set([
  "updated on", "google play id", "category", "version", "size",
  "mod features", "requires", "rating score", "price", "content rating",
  "internet required", "languages",
]);

const memoryCache = new Map();

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...headers,
    },
  });
}

function getConfig(env) {
  const base = String(env.APKMODY_BASE || DEFAULT_BASE).replace(/\/+$/, "");
  const timeoutMs = Math.max(
    1000,
    Math.min(30000, Number(env.APKMODY_TIMEOUT_MS || DEFAULT_TIMEOUT_MS))
  );
  const cacheTtl = Math.max(
    0,
    Math.min(3600, Number(env.CACHE_TTL || DEFAULT_CACHE_TTL))
  );
  const origins = String(env.ALLOW_ORIGINS || "*")
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
  return { base, timeoutMs, cacheTtl, origins };
}

function corsHeaders(request, config) {
  const origin = request.headers.get("Origin");
  let allowOrigin = "*";

  if (config.origins[0] !== "*") {
    allowOrigin = origin && config.origins.includes(origin)
      ? origin
      : config.origins[0] || "null";
  }

  return {
    "access-control-allow-origin": allowOrigin,
    "access-control-allow-methods": "GET, OPTIONS",
    "access-control-allow-headers": "Content-Type",
    "access-control-max-age": "86400",
    "vary": "Origin",
  };
}

function sendJson(request, data, status, config) {
  return json(data, status, corsHeaders(request, config));
}

function cacheGet(key) {
  const item = memoryCache.get(key);
  if (!item) return undefined;
  if (item.expiresAt <= Date.now()) {
    memoryCache.delete(key);
    return undefined;
  }
  return item.value;
}

function cacheSet(key, value, ttl) {
  if (ttl <= 0) return value;

  if (memoryCache.size >= MAX_CACHE_ENTRIES) {
    const now = Date.now();
    for (const [k, item] of memoryCache) {
      if (item.expiresAt <= now) memoryCache.delete(k);
    }
    while (memoryCache.size >= MAX_CACHE_ENTRIES) {
      memoryCache.delete(memoryCache.keys().next().value);
    }
  }

  memoryCache.set(key, {
    value,
    expiresAt: Date.now() + ttl * 1000,
  });
  return value;
}

async function fetchHtml(path, config, referer = null) {
  const url = config.base + path;
  const headers = {
    "user-agent": UA,
    "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "accept-language": "en-US,en;q=0.9",
  };
  if (referer) headers.referer = referer;

  let response;
  try {
    response = await fetch(url, {
      method: "GET",
      headers,
      redirect: "follow",
      signal: AbortSignal.timeout(config.timeoutMs),
    });
  } catch (error) {
    if (error?.name === "TimeoutError" || error?.name === "AbortError") {
      throw new ApiError(504, `upstream timeout: ${path}`);
    }
    throw new ApiError(502, `upstream unreachable: ${error?.message || error}`);
  }

  if (response.status === 404) {
    throw new ApiError(404, `not found: ${path}`);
  }
  if (!response.ok) {
    throw new ApiError(502, `upstream returned ${response.status}: ${path}`);
  }

  return await response.text();
}

/* Small HTML helpers. These avoid shipping a DOM/parser dependency. */

function decodeEntities(value) {
  if (!value) return "";
  const named = {
    amp: "&", apos: "'", quot: '"', lt: "<", gt: ">",
    nbsp: " ", ndash: "–", mdash: "—", rsquo: "’", lsquo: "‘",
    rdquo: "”", ldquo: "“", hellip: "…", copy: "©", reg: "®",
  };

  return String(value)
    .replace(/&#(\d+);?/g, (_, n) => {
      const cp = Number(n);
      try { return String.fromCodePoint(cp); } catch { return ""; }
    })
    .replace(/&#x([0-9a-f]+);?/gi, (_, n) => {
      const cp = parseInt(n, 16);
      try { return String.fromCodePoint(cp); } catch { return ""; }
    })
    .replace(/&([a-z]+);/gi, (whole, name) =>
      Object.prototype.hasOwnProperty.call(named, name.toLowerCase())
        ? named[name.toLowerCase()]
        : whole
    );
}

function textOf(html) {
  return decodeEntities(
    String(html || "")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]*>/g, " ")
      .replace(/\s+/g, " ")
      .trim()
  );
}

function attr(tag, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = String(tag || "").match(
    new RegExp(`\\b${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i")
  );
  return match ? decodeEntities(match[1] ?? match[2] ?? match[3] ?? "") : null;
}

function firstBlock(html, tagName, predicate = "") {
  const re = new RegExp(
    `<${tagName}\\b([^>]*)>([\\s\\S]*?)<\\/${tagName}\\s*>`,
    "gi"
  );
  let match;
  while ((match = re.exec(html))) {
    const opening = `<${tagName}${match[1]}>`;
    if (!predicate || predicate.test(opening)) {
      return { opening, attrs: match[1], inner: match[2], full: match[0] };
    }
  }
  return null;
}

function allBlocks(html, tagName) {
  const re = new RegExp(
    `<${tagName}\\b([^>]*)>([\\s\\S]*?)<\\/${tagName}\\s*>`,
    "gi"
  );
  const out = [];
  let match;
  while ((match = re.exec(html))) {
    out.push({
      opening: `<${tagName}${match[1]}>`,
      attrs: match[1],
      inner: match[2],
      full: match[0],
    });
  }
  return out;
}

function firstTag(html, tagName, predicate = "") {
  const re = new RegExp(`<${tagName}\\b[^>]*>`, "gi");
  let match;
  while ((match = re.exec(html))) {
    if (!predicate || predicate.test(match[0])) return match[0];
  }
  return null;
}

function allTags(html, tagName, predicate = "") {
  const re = new RegExp(`<${tagName}\\b[^>]*>`, "gi");
  const out = [];
  let match;
  while ((match = re.exec(html))) {
    if (!predicate || predicate.test(match[0])) out.push(match[0]);
  }
  return out;
}

function hasClass(tag, className) {
  const classes = attr(tag, "class") || "";
  return classes.split(/\s+/).includes(className);
}

function sizeMatch(value) {
  return String(value || "").match(/(\d+(?:\.\d+)?\s*(?:KB|MB|GB))/i)?.[1] || null;
}

// A small stack-based HTML reader for the nested elements used by APKMODY's
// download list. Regex-only block extraction cannot handle nested <div>s.
function parseHtmlTree(html) {
  const root = { tag: '#root', attrs: '', children: [], parent: null };
  const stack = [root];
  const voidTags = new Set(['area','base','br','col','embed','hr','img','input','link','meta','param','source','track','wbr']);
  const tokenRe = /<!--[\s\S]*?-->|<![^>]*>|<\?[\s\S]*?\?>|<\/?[a-zA-Z][^>]*>|[^<]+/g;
  let token;
  while ((token = tokenRe.exec(String(html || '')))) {
    const raw = token[0];
    if (raw.startsWith('<!--') || raw.startsWith('<!') || raw.startsWith('<?')) continue;
    if (raw.startsWith('</')) {
      const name = raw.slice(2).match(/^\s*([\w:-]+)/)?.[1]?.toLowerCase();
      if (!name) continue;
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tag === name) { stack.length = i; break; }
      }
      continue;
    }
    if (raw.startsWith('<')) {
      const name = raw.slice(1).match(/^\s*([\w:-]+)/)?.[1]?.toLowerCase();
      if (!name) continue;
      const nameMatch = raw.slice(1).match(/^\s*[\w:-]+/);
      if (!nameMatch) continue;
      const attrs = raw.slice(1 + nameMatch[0].length, raw.length - 1);
      const node = { tag: name, attrs, children: [], parent: stack[stack.length - 1] };
      node.parent.children.push(node);
      if (!voidTags.has(name) && !/\/\s*>$/.test(raw)) stack.push(node);
      continue;
    }
    stack[stack.length - 1].children.push({ tag: '#text', text: raw, children: [], parent: stack[stack.length - 1] });
  }
  return root;
}

function nodeAttr(node, name) { return attr(node?.attrs || '', name); }
function nodeHasClass(node, name) { return (nodeAttr(node, 'class') || '').split(/\s+/).includes(name); }
function descendants(node, predicate, out = []) {
  for (const child of node?.children || []) {
    if (child.tag !== '#text' && predicate(child)) out.push(child);
    if (child.children?.length) descendants(child, predicate, out);
  }
  return out;
}
function nodeText(node) {
  if (!node) return '';
  if (node.tag === '#text') return node.text || '';
  return (node.children || []).map(nodeText).join(' ');
}
function firstNode(node, predicate) { return descendants(node, predicate, [])[0] || null; }

function parseVersions(html) {
  const tree = parseHtmlTree(html);
  const main = firstNode(tree, (n) => nodeAttr(n, 'id') === 'main-download-list') || tree;
  const lists = descendants(main, (n) => nodeHasClass(n, 'download-list'));
  const list = lists[0] || main;
  // Match BeautifulSoup's `.download-list > details, .download-list > a[href]`.
  const rows = (list.children || []).filter((n) =>
    n.tag === 'details' || (n.tag === 'a' && !!nodeAttr(n, 'href'))
  );
  const seen = new Set();
  const output = [];

  for (const row of rows) {
    let href = nodeAttr(row, 'href') || '';
    if (row.tag === 'details') {
      const anchor = firstNode(row, (n) => n.tag === 'a' && /\/download\//i.test(nodeAttr(n, 'href') || ''));
      href = nodeAttr(anchor, 'href') || '';
    }
    const match = href.match(/\/(apps|games)\/([^/?#]+)\/download\/(\d+)(?:[/?#]|$)/i);
    if (!match) continue;
    const index = Number(match[3]);
    if (seen.has(index)) continue;
    seen.add(index);

    const item = firstNode(row, (n) => nodeHasClass(n, 'download-item')) || row;
    const name = firstNode(item, (n) => n.tag === 'div' && nodeHasClass(n, 'download-item-name')) || item;
    const labelNode = firstNode(name, (n) => n.tag === 'span' && nodeHasClass(n, 'color__blue'));
    const label = textOf(nodeText(labelNode));
    const button = firstNode(item, (n) => n.tag === 'a' && nodeHasClass(n, 'button')) || row;
    const size = sizeMatch(textOf(nodeText(button)));
    const note = firstNode(item, (n) => nodeHasClass(n, 'download-item-note'));
    const tags = descendants(item, (n) => n.tag === 'span' && nodeHasClass(n, 'app-tag'))
      .map((n) => textOf(nodeText(n))).filter(Boolean);
    const versionMatch = label.match(/\bv([\w.-]+)$/i);

    output.push({
      index,
      label,
      version: versionMatch?.[1] || null,
      tags,
      size,
      note: note ? textOf(nodeText(note)) : null,
      page_url: href,
    });
  }
  return output.sort((a, b) => a.index - b.index);
}

function parseJsonLd(html) {
  const scripts = allBlocks(html, "script");
  for (const script of scripts) {
    if (!/application\/ld\+json/i.test(script.opening)) continue;
    try {
      const parsed = JSON.parse(script.inner.trim());
      const graph = Array.isArray(parsed) ? parsed :
        Array.isArray(parsed["@graph"]) ? parsed["@graph"] : [parsed];
      const found = graph.find((node) =>
        String(node?.["@type"] || "").includes("MobileApplication")
      );
      if (found) return found;
    } catch {
      // Ignore malformed structured data.
    }
  }
  return {};
}

function parseApp(html, slug, kind, config) {
  const ld = parseJsonLd(html);
  const info = {};

  const appInfo = firstBlock(html, "table", /\bid\s*=\s*["']app-info["']/i);
  for (const tr of allBlocks(appInfo?.inner || "", "tr")) {
    const th = firstBlock(tr.inner, "th");
    const td = firstBlock(tr.inner, "td");
    const label = textOf(th?.inner || "").toLowerCase().replace(/:$/, "");
    if (LABELS.has(label) && td) info[label] = textOf(td.inner);
  }

  const h1 = firstBlock(html, "h1");
  const h1Span = firstBlock(h1?.inner || "", "span");
  const iconBlock = firstBlock(html, "div", /\bclass\s*=\s*["'][^"']*\bapp-icon\b/i);
  const iconTag = firstTag(iconBlock?.inner || "", "img");
  const coverTag = firstTag(html, "meta", /\bproperty\s*=\s*["']og:image["']/i);
  const publisherBlock = firstBlock(html, "div", /\bclass\s*=\s*["'][^"']*\bapp-name\b/i);
  const publisherLink = firstBlock(publisherBlock?.inner || "", "a");

  const badges = allBlocks(html, "div")
    .filter((b) => hasClass(b.opening, "app-badge"))
    .map((b) => textOf(b.inner));

  const aggregate = ld.aggregateRating || {};
  const author = ld.author || {};
  const screenshotsBlock = firstBlock(html, "div", /\bclass\s*=\s*["'][^"']*\bscreenshots\b/i);
  const screenshots = allTags(screenshotsBlock?.inner || "", "a")
    .filter((tag) => hasClass(tag, "screenshot"))
    .map((tag) => attr(tag, "data-src"))
    .filter(Boolean);

  const timeTag = firstTag(appInfo?.inner || "", "time");

  const ratingRaw = aggregate.ratingValue;
  const rating = ratingRaw == null || ratingRaw === "" ? null : Number(ratingRaw);

  return {
    slug,
    kind,
    name: h1Span ? textOf(h1Span.inner) : (h1 ? textOf(h1.inner) : slug),
    title: h1 ? textOf(h1.inner) : slug,
    url: `${config.base}/${kind}/${slug}`,
    icon: iconTag ? attr(iconTag, "src") : null,
    cover: coverTag ? attr(coverTag, "content") : null,
    screenshots,
    version: info.version || ld.softwareVersion || null,
    mod_features: info["mod features"] || null,
    size: info.size || ld.fileSize || null,
    updated_on: timeTag ? textOf(timeTag) : (info["updated on"] || null),
    package_id: info["google play id"] || null,
    category: info.category || null,
    requires: info.requires || ld.operatingSystem || null,
    price: info.price || null,
    content_rating: info["content rating"] || ld.contentRating || null,
    languages: (info.languages || "").split(",").map((x) => x.trim()).filter(Boolean),
    rating: Number.isFinite(rating) ? rating : null,
    review_count: aggregate.reviewCount ?? null,
    downloads: badges.find((b) => /\d/.test(b) && !/star/i.test(b)) || null,
    publisher: publisherLink ? textOf(publisherLink.inner) : (author.name || null),
    description: ld.description || null,
    versions: parseVersions(html),
  };
}

function validateSlug(slug) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._%-]*$/.test(slug)) {
    throw new ApiError(422, `invalid slug: ${slug}`);
  }
  return slug;
}

async function loadPage(slug, kind, config) {
  validateSlug(slug);
  const kinds = kind ? [kind] : ["apps", "games"];

  for (const candidate of kinds) {
    try {
      const html = await fetchHtml(`/${candidate}/${slug}`, config);
      return { kind: candidate, html };
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 404) throw error;
    }
  }

  throw new ApiError(404, `no app or game with slug '${slug}'`);
}

async function getApp(slug, kind, config) {
  const key = `app:${kind || "auto"}:${slug}`;
  const hit = cacheGet(key);
  if (hit !== undefined) return hit;

  const loaded = await loadPage(slug, kind, config);
  const parsed = parseApp(loaded.html, slug, loaded.kind, config);
  return cacheSet(key, parsed, config.cacheTtl);
}

async function handleSearch(url, config) {
  const q = url.searchParams.get("q") || "";
  const page = Number(url.searchParams.get("page") || "1");
  const type = url.searchParams.get("type") || "all";

  if (q.length < 2 || q.length > 156) {
    throw new ApiError(422, "q must contain between 2 and 156 characters");
  }
  if (!Number.isInteger(page) || page < 1 || page > 100) {
    throw new ApiError(422, "page must be between 1 and 100");
  }
  if (!["all", "apps", "games"].includes(type)) {
    throw new ApiError(422, "type must be all, apps, or games");
  }

  const key = `search:${type}:${page}:${q.toLowerCase()}`;
  const hit = cacheGet(key);
  if (hit !== undefined) return hit;

  const path = `/search/${encodeURIComponent(q)}` + (page > 1 ? `/page/${page}` : "");
  const html = await fetchHtml(path, config);

  // Do not require .top-nav__title to be a DIV (the source site's
  // markup can use a heading or another element). More importantly, do
  // not reject the page before checking the actual result links.
  const titleMatch = html.match(
    /<([a-z][\w:-]*)\b(?=[^>]*\bclass\s*=\s*["'][^"']*\btop-nav__title\b)[^>]*>([\s\S]*?)<\/\1\s*>/i
  );
  const pageTitle = titleMatch ? textOf(titleMatch[2]) : "";

  const results = [];
  const articles = allBlocks(html, "article")
    .filter((b) => hasClass(b.opening, "flex-item"));

  for (const article of articles) {
    const anchors = allBlocks(article.inner, "a");
    const anchor = anchors.find((a) => hasClass(a.opening, "app") && attr(a.opening, "href"));
    if (!anchor) continue;

    const href = attr(anchor.opening, "href");
    let parsed;
    try { parsed = new URL(href, config.base); } catch { continue; }

    const match = parsed.pathname.match(/^\/(apps|games)\/([^/?#]+)$/);
    let itemKind, slug;

    if (match) {
      itemKind = match[1];
      slug = match[2];
    } else if (parsed.pathname.startsWith("/blog/")) {
      itemKind = "blog";
      slug = parsed.pathname.split("/").filter(Boolean).pop();
    } else {
      continue;
    }

    if (type !== "all" && itemKind !== type) continue;

    const sub = allBlocks(anchor.inner, "div")
      .find((b) => hasClass(b.opening, "app-sub-text"));
    const parts = sub
      ? textOf(sub.inner).split("•").map((x) => x.trim()).filter(Boolean)
      : [];
    const versionPart = parts.find((x) => /^v[\w.-]+$/i.test(x));
    const version = versionPart ? versionPart.slice(1) : null;
    const imageTag = firstTag(anchor.inner, "img");

    const h2 = firstBlock(anchor.inner, "h2");
    results.push({
      slug,
      kind: itemKind,
      title: h2 ? textOf(h2.inner) : textOf(anchor.inner),
      url: href,
      thumb: imageTag ? (attr(imageTag, "src") || attr(imageTag, "data-src")) : null,
      version,
      features: parts.find((x) => x !== `v${version}`) || null,
    });
  }

  // A missing title is not itself an error. If there are no results either,
  // distinguish a likely challenge/error page from a valid empty result page.
  if (!pageTitle && results.length === 0 && /cloudflare|captcha|verify you are human|access denied|just a moment/i.test(textOf(html).slice(0, 2500))) {
    throw new ApiError(502, "upstream returned an anti-bot or access-denied page");
  }

  const pagination = allBlocks(html, "a")
    .filter((b) => hasClass(b.opening, "button"))
    .map((b) => Number(textOf(b.inner)))
    .filter((n) => Number.isInteger(n) && n > 0);

  return cacheSet(key, {
    query: q,
    page,
    total_pages: pagination.length ? Math.max(...pagination) : null,
    has_next: pagination.length ? page < Math.max(...pagination) : false,
    results,
  }, config.cacheTtl);
}

async function handleDownload(slug, index, url, config) {
  validateSlug(slug);
  if (!Number.isInteger(index) || index < 0 || index > 50) {
    throw new ApiError(422, "index must be between 0 and 50");
  }

  const kind = url.searchParams.get("kind");
  if (kind && !["apps", "games"].includes(kind)) {
    throw new ApiError(422, "kind must be apps or games");
  }

  const info = await getApp(slug, kind, config);
  const version = info.versions.find((v) => v.index === index);
  if (!version) throw new ApiError(404, `${slug} has no version index ${index}`);

  const key = `link:${info.kind}:${slug}:${index}`;
  if (url.searchParams.get("refresh") !== "true") {
    const hit = cacheGet(key);
    if (hit !== undefined) return hit;
  }

  const pagePath = `/${info.kind}/${slug}/download/${index}`;
  const html = await fetchHtml(
    pagePath,
    config,
    `${config.base}/${info.kind}/${slug}`
  );

  const button = firstTag(html, "a", /\bid\s*=\s*["']d-button["']/i) ||
    firstTag(html, "button", /\bid\s*=\s*["']d-button["']/i);
  if (!button) throw new ApiError(502, "download button missing");

  const direct = attr(button, "href");
  const encoded = attr(button, "data-href");
  let decoded = "";
  if (encoded) {
    try { decoded = atob(encoded); } catch { /* malformed base64 */ }
  }

  const candidates = [direct, decoded].filter((candidate) => {
    if (!candidate) return false;
    try {
      return ALLOWED_HOSTS.has(new URL(candidate).hostname.toLowerCase());
    } catch {
      return false;
    }
  });

  if (!candidates.length) {
    throw new ApiError(502, "no allow-listed download host found");
  }

  const h1 = firstBlock(html, "h1");
  const afterH1 = h1 ? html.slice(html.indexOf(h1.full) + h1.full.length) : "";
  const sibling = firstBlock(afterH1, "span");
  const filenameText = sibling ? textOf(sibling.inner) : `${slug}.apk`;
  const filename = filenameText.split(/[\\/]/).pop() || `${slug}.apk`;
  const size = sizeMatch(textOf(button));

  const result = {
    slug,
    kind: info.kind,
    index,
    version: version.version,
    tags: version.tags,
    filename,
    size: size || version.size,
    url: candidates[0],
    backup_url: candidates[1] || null,
    referer: `${config.base}${pagePath}`,
    source_page: `${config.base}${pagePath}`,
    cached_for: config.cacheTtl,
    note: "URL is short-lived; call with refresh=true if it 403s.",
  };

  return cacheSet(key, result, config.cacheTtl);
}

async function route(request, env) {
  const config = getConfig(env);
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(request, config) });
  }

  if (request.method !== "GET") {
    return sendJson(request, { detail: "Method Not Allowed" }, 405, config);
  }

  // Fast paths: no scraping, no parser, no upstream request.
  if (path === "/favicon.ico") {
    return new Response(null, { status: 204, headers: corsHeaders(request, config) });
  }
  if (path === "/healthz") {
    return sendJson(request, { ok: true }, 200, config);
  }
  if (path === "/") {
    return sendJson(request, {
      name: "apkmody API",
      version: "2.0.0",
      endpoints: [
        "GET /api/search?q=&page=&type=all|apps|games",
        "GET /api/app/:slug?kind=",
        "GET /api/app/:slug/downloads?kind=",
        "GET /api/app/:slug/images?kind=",
        "GET /api/download/:slug/:index?kind=&refresh=true",
        "GET /healthz",
      ],
    }, 200, config);
  }

  try {
    let data;

    if (path === "/api/search") {
      data = await handleSearch(url, config);
    } else {
      let match = path.match(/^\/api\/app\/([^/]+)$/);
      if (match) {
        const kind = url.searchParams.get("kind");
        if (kind && !["apps", "games"].includes(kind)) {
          throw new ApiError(422, "kind must be apps or games");
        }
        data = await getApp(match[1], kind, config);
      } else if ((match = path.match(/^\/api\/app\/([^/]+)\/downloads$/))) {
        const kind = url.searchParams.get("kind");
        if (kind && !["apps", "games"].includes(kind)) {
          throw new ApiError(422, "kind must be apps or games");
        }
        const info = await getApp(match[1], kind, config);
        data = { slug: match[1], kind: info.kind, versions: info.versions };
      } else if ((match = path.match(/^\/api\/app\/([^/]+)\/images$/))) {
        const kind = url.searchParams.get("kind");
        if (kind && !["apps", "games"].includes(kind)) {
          throw new ApiError(422, "kind must be apps or games");
        }
        const info = await getApp(match[1], kind, config);
        data = {
          slug: match[1],
          icon: info.icon,
          cover: info.cover,
          screenshots: info.screenshots,
          referer: info.url,
        };
      } else if ((match = path.match(/^\/api\/download\/([^/]+)\/(\d+)$/))) {
        data = await handleDownload(match[1], Number(match[2]), url, config);
      } else {
        throw new ApiError(404, "Not Found");
      }
    }

    return sendJson(request, data, 200, config);
  } catch (error) {
    const status = error instanceof ApiError ? error.status : 500;
    const message = error instanceof ApiError
      ? error.message
      : "Internal Server Error";

    // Keep implementation details out of public responses.
    return sendJson(request, { detail: message }, status, config);
  }
}

export default {
  async fetch(request, env) {
    return route(request, env);
  },
};
