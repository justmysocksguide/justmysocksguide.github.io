"""Validate the Pages artifact. Network requests require --submit."""
import argparse
import datetime
import json
import re
import subprocess
import time
import urllib.request
import xml.etree.ElementTree as ET
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import quote, urljoin, urlsplit, unquote, parse_qs

ROOT = Path(__file__).resolve().parents[1]
DIST = ROOT / "web/dist"
HOST = "justmysocksguide.github.io"
SITE = "https://" + HOST + "/"


def require(ok, message):
    if not ok:
        raise ValueError(message)


def page_url(path):
    return SITE + quote(path.removesuffix("index.html"))


class Links(HTMLParser):
    def __init__(self, page, routes):
        super().__init__()
        self.page = page
        self.routes = routes
        self.canonical = []
        self.noindex = False

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        href = a.get("href")
        if tag == "meta" and (a.get("name") or "").lower() == "robots":
            if "noindex" in (a.get("content") or "").lower():
                self.noindex = True
        if tag == "link" and a.get("rel") == "canonical":
            self.canonical.append(href)
        if tag != "a" or not href:
            return
        url = urlsplit(urljoin(self.page, href))
        require(url.scheme != "aff", f"Unresolved affiliate link on {self.page}")
        if url.path.endswith("/aff.php") and "aff" in parse_qs(url.query):
            rel = set(a.get("rel", "").split())
            require(url.scheme == "https" and {"sponsored", "nofollow", "noopener", "noreferrer"} <= rel,
                    f"Invalid affiliate link on {self.page}")
        if url.hostname == HOST:
            path = unquote(url.path.lstrip("/"))
            require(SITE + quote(path) in self.routes or (DIST / path).is_file(),
                    f"Invalid internal link on {self.page}: {href}")


def validate():
    keys = [p for p in DIST.glob("*.txt") if re.fullmatch("[0-9a-f]{32}", p.stem)]
    require(len(keys) == 1 and keys[0].read_text().strip() == keys[0].stem, "Invalid IndexNow file")
    index = ET.parse(DIST / "sitemap-index.xml")
    require([x.text for x in index.findall(".//{*}loc")] == [SITE + "sitemap-0.xml"], "Unexpected sitemap")
    pages = {page_url(p.relative_to(DIST).as_posix()): p for p in DIST.rglob("index.html")}
    entries = ET.parse(DIST / "sitemap-0.xml").findall("{*}url")
    urls = [e.findtext("{*}loc") for e in entries]
    parsed = {}
    for url, file in pages.items():
        parser = Links(url, pages)
        parser.feed(file.read_text(encoding="utf-8"))
        parser.close()
        parsed[url] = parser
    indexable = {url for url, parser in parsed.items() if not parser.noindex}
    require(indexable and len(indexable) == len(urls) and set(urls) == indexable, "Sitemap mismatch")
    for entry in entries:
        date = entry.findtext("{*}lastmod")
        if date:
            datetime.date.fromisoformat(date)
    for url, parser in parsed.items():
        if parser.noindex:
            require(len(parser.canonical) == 1 and parser.canonical[0] in indexable,
                    f"Invalid canonical on noindex page {url}")
        else:
            require(parser.canonical == [url], f"Invalid canonical on {url}")
    print(f"Validated {len(indexable)} indexable pages ({len(pages) - len(indexable)} noindex) and sitemap")
    return keys[0].stem


def changed(base):
    require(re.fullmatch("[0-9a-f]{40}", base) or base == "HEAD", "Invalid base revision")
    if base == "0" * 40:
        return []
    paths = subprocess.check_output(
        ["git", "diff", "--no-renames", "--name-only", "-z", base, "--", "web/dist/"],
        cwd=ROOT, encoding="utf-8").split("\0")
    return sorted({page_url(p.removeprefix("web/dist/")) for p in paths if p.endswith("/index.html")})


def submit(key, urls):
    location = SITE + key + ".txt"
    for attempt in range(5):
        try:
            with urllib.request.urlopen(location, timeout=15) as response:
                require(response.read().strip() == key.encode(), "Published key mismatch")
            break
        except (OSError, ValueError):
            if attempt == 4:
                raise
            time.sleep(10)
    payload = dict(host=HOST, key=key, keyLocation=location, urlList=urls)
    request = urllib.request.Request("https://api.indexnow.org/indexnow", json.dumps(payload).encode(),
                                     {"Content-Type": "application/json; charset=utf-8"})
    with urllib.request.urlopen(request, timeout=30) as response:
        require(response.status in (200, 202), f"Unexpected IndexNow response: {response.status}")
        print(f"IndexNow HTTP {response.status}, {len(urls)} URLs")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--base")
    parser.add_argument("--submit", action="store_true")
    args = parser.parse_args()
    key = validate()
    if args.base:
        urls = changed(args.base)
        print(f"{len(urls)} changed URLs")
        if urls and args.submit:
            submit(key, urls)
