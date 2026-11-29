"""
apkmody JSON API - FastAPI on Cloudflare Python Workers.

Endpoints return metadata and resolved download URLs; nothing is streamed.

    GET /api/search?q=&page=&type=all|apps|games
    GET /api/app/{slug}?kind=
    GET /api/app/{slug}/downloads?kind=
    GET /api/app/{slug}/images?kind=
    GET /api/download/{slug}/{index}?kind=&refresh=true
    GET /healthz
"""

import asyncio
import base64
import os
import re
import time
from urllib.parse import quote, urlparse

from bs4 import BeautifulSoup
from fastapi import FastAPI, HTTPException, Path, Query
from fastapi.middleware.cors import CORSMiddleware
from pyodide.http import pyfetch

BASE = os.getenv("APKMODY_BASE", "https://apkmody.com")
TIMEOUT = float(os.getenv("APKMODY_TIMEOUT", "15"))
CACHE_TTL = int(os.getenv("CACHE_TTL", "120"))
UA = ("Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36")
ALLOWED_HOSTS = {"s1.1phut.io", "s2.1phut.io", "download.apkmody.dev", "download.apkmody.cc"}

SLUG_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._%\-]*$")
APP_PATH_RE = re.compile(r"^/(apps|games)/([^/?#]+)$")
VERSION_PATH_RE = re.compile(r"/(apps|games)/([^/?#]+)/download/(\d+)$")
SIZE_RE = re.compile(r"(\d+(?:\.\d+)?\s*(?:KB|MB|GB))", re.I)
LABELS = {"updated on", "google play id", "category", "version", "size", "mod features",
          "requires", "rating score", "price", "content rating", "internet required",
          "languages"}

app = FastAPI(title="apkmody API", version="1.0.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=[o.strip() for o in os.getenv("ALLOW_ORIGINS", "*").split(",")],
    allow_methods=["GET"],
    allow_headers=["*"],
)

_cache: dict[str, tuple[float, object]] = {}


def cached(key: str):
    hit = _cache.get(key)
    if hit and hit[0] > time.time():
        return hit[1]
    return None


def store(key: str, value: object) -> object:
    _cache[key] = (time.time() + CACHE_TTL, value)
    if len(_cache) > 400:
        for k in [k for k, (exp, _) in _cache.items() if exp < time.time()]:
            _cache.pop(k, None)
    return value


async def fetch_html(path: str, referer: str | None = None) -> str:
    headers = {
        "User-Agent": UA,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
    }
    if referer:
        headers["Referer"] = referer
    try:
        resp = await asyncio.wait_for(pyfetch(BASE + path, headers=headers), TIMEOUT)
    except asyncio.TimeoutError:
        raise HTTPException(504, f"upstream timeout: {path}")
    except Exception as exc:
        raise HTTPException(502, f"upstream unreachable: {exc}")
    if resp.status == 404:
        raise HTTPException(404, f"not found: {path}")
    if resp.status >= 400:
        raise HTTPException(502, f"upstream returned {resp.status}: {path}")
    return await resp.string()


def require_slug(slug: str) -> str:
    if not SLUG_RE.match(slug):
        raise HTTPException(422, f"invalid slug: {slug}")
    return slug


async def load_page(slug: str, kind: str | None) -> tuple[str, str]:
    require_slug(slug)
    for k in ([kind] if kind else ["apps", "games"]):
        try:
            return k, await fetch_html(f"/{k}/{slug}")
        except HTTPException as exc:
            if exc.status_code != 404:
                raise
    raise HTTPException(404, f"no app or game with slug {slug!r}")


def parse_versions(soup) -> list[dict]:
    container = soup.select_one("#main-download-list") or soup
    out = []
    for node in container.select(".download-list > details, .download-list > a[href]"):
        if node.name == "a":
            href, row = node.get("href", ""), node
        else:
            anchor = node.select_one('a[href*="/download/"]')
            href, row = (anchor.get("href", "") if anchor else ""), node
        match = VERSION_PATH_RE.search(href)
        if not match:
            continue
        item = row.select_one(".download-item") or row
        name_el = item.select_one(".download-item-name .color__blue")
        label = name_el.get_text(strip=True) if name_el else ""
        size = SIZE_RE.search((item.select_one("a.button") or row).get_text(" ", strip=True))
        note = item.select_one(".download-item-note")
        out.append({
            "index": int(match.group(3)),
            "label": label,
            "version": (re.search(r"\bv([\w.\-]+)$", label) or [None, None])[1],
            "tags": [t.get_text(strip=True) for t in item.select(".app-tag")],
            "size": size.group(1) if size else None,
            "note": note.get_text(" ", strip=True) if note else None,
            "page_url": href,
        })
    return out


def parse_app(html: str, slug: str, kind: str) -> dict:
    soup = BeautifulSoup(html, "html.parser")
    ld = {}
    for tag in soup.select('script[type="application/ld+json"]'):
        try:
            for node in (json_loads(tag.string) or {}).get("@graph", []):
                if "MobileApplication" in str(node.get("@type", "")):
                    ld = node
        except Exception:
            pass

    info = {}
    for tr in soup.select("#app-info tr"):
        th, td = tr.select_one("th"), tr.select_one("td")
        label = (th.get_text(strip=True) if th else "").lower().rstrip(":")
        if label in LABELS and td is not None:
            info[label] = td.get_text(" ", strip=True)

    h1 = soup.select_one("h1")
    icon = soup.select_one(".app-icon img")
    cover = soup.select_one('meta[property="og:image"]')
    pub = soup.select_one(".app-name span a")
    badges = [b.get_text(" ", strip=True) for b in soup.select(".app-badge")]
    rating = (ld.get("aggregateRating") or {}).get("ratingValue")

    return {
        "slug": slug,
        "kind": kind,
        "name": (h1.select_one("span").get_text(strip=True)
                 if h1 and h1.select_one("span") else slug),
        "title": h1.get_text(" ", strip=True) if h1 else slug,
        "url": f"{BASE}/{kind}/{slug}",
        "icon": icon.get("src") if icon else None,
        "cover": cover.get("content") if cover else None,
        "screenshots": [a.get("data-src") for a in soup.select(".screenshots a.screenshot")],
        "version": info.get("version") or ld.get("softwareVersion"),
        "mod_features": info.get("mod features"),
        "size": info.get("size") or ld.get("fileSize"),
        "updated_on": (soup.select_one("#app-info time").get_text(strip=True)
                       if soup.select_one("#app-info time") else info.get("updated on")),
        "package_id": info.get("google play id"),
        "category": info.get("category"),
        "requires": info.get("requires") or ld.get("operatingSystem"),
        "price": info.get("price"),
        "content_rating": info.get("content rating") or ld.get("contentRating"),
        "languages": [x.strip() for x in (info.get("languages") or "").split(",") if x.strip()],
        "rating": float(rating) if rating else None,
        "review_count": (ld.get("aggregateRating") or {}).get("reviewCount"),
        "downloads": next((b for b in badges if re.search(r"\d", b) and "star" not in b), None),
        "publisher": pub.get_text(strip=True) if pub else (ld.get("author") or {}).get("name"),
        "description": ld.get("description"),
        "versions": parse_versions(soup),
    }


def json_loads(raw: str | None) -> dict:
    import json
    return json.loads(raw or "{}")


async def get_app(slug: str, kind: str | None) -> dict:
    key = f"app:{kind}:{slug}"
    hit = cached(key)
    if hit is not None:
        return hit
    resolved_kind, html = await load_page(slug, kind)
    return store(key, parse_app(html, slug, resolved_kind))


@app.get("/healthz")
async def healthz():
    return {"ok": True}


@app.get("/api/search")
async def search(
    q: str = Query(..., min_length=2, max_length=156),
    page: int = Query(1, ge=1, le=100),
    type: str = Query("all", pattern="^(all|apps|games)$"),
):
    key = f"search:{type}:{page}:{q.lower()}"
    hit = cached(key)
    if hit is not None:
        return hit

    path = f"/search/{quote(q, safe='')}" + (f"/page/{page}" if page > 1 else "")
    soup = BeautifulSoup(await fetch_html(path), "html.parser")
    title = soup.select_one(".top-nav__title")
    if not title or "search" not in title.get_text(strip=True).lower():
        raise HTTPException(502, f"unexpected page for {path!r}")

    results = []
    for a in soup.select("article.flex-item a.app[href]"):
        p = urlparse(a["href"]).path
        match = APP_PATH_RE.match(p)
        if match:
            item_kind, slug = match.groups()
        elif p.startswith("/blog/"):
            item_kind, slug = "blog", p.rsplit("/", 1)[-1]
        else:
            continue
        if type != "all" and item_kind != type:
            continue
        sub = a.select_one(".app-sub-text")
        parts = [x.strip() for x in (sub.get_text(" ", strip=True).split("•") if sub else [])
                 if x.strip()]
        ver = next((x[1:] for x in parts if re.fullmatch(r"v[\w.\-]+", x)), None)
        icon = a.select_one("img")
        results.append({
            "slug": slug,
            "kind": item_kind,
            "title": (a.select_one("h2") or a).get_text(strip=True),
            "url": a["href"],
            "thumb": icon.get("src") if icon else None,
            "version": ver,
            "features": next((x for x in parts if x != f"v{ver}"), None),
        })

    pages = [int(a.get_text(strip=True)) for a in soup.select(".archive-pagination a.button")
             if a.get_text(strip=True).isdigit()]
    return store(key, {
        "query": q,
        "page": page,
        "total_pages": max(pages) if pages else None,
        "has_next": bool(pages and page < max(pages)),
        "results": results,
    })


@app.get("/api/app/{slug}")
async def app_detail(
    slug: str = Path(...),
    kind: str | None = Query(None, pattern="^(apps|games)$"),
):
    return await get_app(slug, kind)


@app.get("/api/app/{slug}/downloads")
async def app_downloads(
    slug: str = Path(...),
    kind: str | None = Query(None, pattern="^(apps|games)$"),
):
    info = await get_app(slug, kind)
    return {"slug": slug, "kind": info["kind"], "versions": info["versions"]}


@app.get("/api/app/{slug}/images")
async def app_images(
    slug: str = Path(...),
    kind: str | None = Query(None, pattern="^(apps|games)$"),
):
    info = await get_app(slug, kind)
    return {
        "slug": slug,
        "icon": info["icon"],
        "cover": info["cover"],
        "screenshots": info["screenshots"],
        "referer": info["url"],
    }


@app.get("/api/download/{slug}/{index}")
async def download_link(
    slug: str = Path(...),
    index: int = Path(..., ge=0, le=50),
    kind: str | None = Query(None, pattern="^(apps|games)$"),
    refresh: bool = False,
):
    info = await get_app(slug, kind)
    if not any(v["index"] == index for v in info["versions"]):
        raise HTTPException(404, f"{slug} has no version index {index}")

    key = f"link:{info['kind']}:{slug}:{index}"
    if not refresh:
        hit = cached(key)
        if hit is not None:
            return hit

    page_path = f"/{info['kind']}/{slug}/download/{index}"
    soup = BeautifulSoup(
        await fetch_html(page_path, referer=f"{BASE}/{info['kind']}/{slug}"), "html.parser"
    )

    button = soup.select_one("#d-button")
    if not button:
        raise HTTPException(502, "download button missing")

    decoded = ""
    try:
        decoded = base64.b64decode(button.get("data-href") or "").decode()
    except Exception:
        pass

    candidates = [c for c in (button.get("href"), decoded)
                  if c and (urlparse(c).hostname or "").lower() in ALLOWED_HOSTS]
    if not candidates:
        raise HTTPException(502, "no allow-listed download host found")

    h1 = soup.select_one("h1")
    sibling = h1.find_next_sibling("span") if h1 else None
    filename = os.path.basename(sibling.get_text(strip=True)) if sibling else f"{slug}.apk"
    size = SIZE_RE.search(button.get_text(" ", strip=True))
    version = next(v for v in info["versions"] if v["index"] == index)

    return store(key, {
        "slug": slug,
        "kind": info["kind"],
        "index": index,
        "version": version["version"],
        "tags": version["tags"],
        "filename": filename,
        "size": size.group(1) if size else version["size"],
        "url": candidates[0],
        "backup_url": next((c for c in candidates[1:]), None),
        "referer": f"{BASE}{page_path}",
        "source_page": f"{BASE}{page_path}",
        "cached_for": CACHE_TTL,
        "note": "URL is short-lived; call with refresh=true if it 403s.",
    })
