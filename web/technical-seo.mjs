import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'parse5';

const read = file => readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
const affiliateRel = 'sponsored nofollow noopener noreferrer';

// Edit only the affected attributes. Re-serializing the entire DOM changes Astro markup.
export function fixLinks(html, page, routes, config) {
  const edits = [];
  const document = parse(html, { sourceCodeLocationInfo: true });
  function visit(node) {
    if (node.tagName === 'a') {
      const attrs = Object.fromEntries(node.attrs.map(a => [a.name, a.value]));
      if (attrs.href) {
        const set = (name, value) => {
          if (attrs[name] === value) return;
          const tag = node.sourceCodeLocation.startTag;
          const loc = tag.attrs[name];
          const start = loc?.startOffset ?? tag.endOffset - 1;
          const escaped = value.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
          edits.push([start, loc?.endOffset ?? start, (loc ? '' : ' ') + name + '="' + escaped + '"']);
        };
        let href = attrs.href;
        if (href.startsWith('aff://')) {
          const pid = href.slice(6);
          if (!/^(base|\d+)$/.test(pid)) throw Error('Invalid affiliate ID on ' + page);
          href = config.getAffiliateLink(pid);
          set('href', href);
        }
        const url = new URL(href, page);
        if (config.mirrors.some(m => m.domain === url.hostname) ||
            /^(?:www\.)?justmysocks\d*\.net$/.test(url.hostname)) {
          const ids = url.searchParams.getAll('aff');
          if (url.pathname !== '/members/aff.php' || ids.length !== 1 || ids[0] !== config.affiliateId) {
            throw Error(`Invalid JMS affiliate link on ${page}: ${href}`);
          }
        }
        if (url.pathname.endsWith('/aff.php') && url.searchParams.has('aff')) {
          set('target', '_blank');
          set('rel', affiliateRel);
        } else if (url.origin === page.origin && !url.pathname.endsWith('/') &&
                   routes.has(url.pathname + '/')) {
          set('href', url.pathname + '/' + url.search + url.hash);
        }
      }
    }
    node.childNodes?.forEach(visit);
  }
  visit(document);
  for (const [start, end, replacement] of edits.sort((a,b) => b[0] - a[0])) {
    html = html.slice(0, start) + replacement + html.slice(end);
  }
  return html;
}

// Seed dates for unchanged pages on the first build from committed HTML history.
function history(dir) {
  const dates = new Map();
  try {
    const log = execFileSync('git', ['log', '--format=@%cs', '--name-only', '--relative', '--', '.'],
      { cwd: fileURLToPath(dir), encoding: 'utf8' });
    let date;
    for (const line of log.split(/\r?\n/)) {
      if (line.startsWith('@')) date = line.slice(1);
      else if (line.endsWith('index.html') && !dates.has(line)) dates.set(line, date);
    }
  } catch { /* No Git history available in a source archive. */ }
  return dates;
}

export function technicalSeo(config) {
  const previous = new Map();
  let site;
  const entries = /<url><loc>([^<]+)<\/loc>(?:<lastmod>([^<]+)<\/lastmod>)?/g;
  const fileName = url => decodeURIComponent(url.pathname.slice(1)) + 'index.html';
  return {
    name: 'technical-seo',
    hooks: {
      'astro:config:done'({ config: astro }) {
        site = new URL(astro.site);
        const map = new URL('sitemap-0.xml', astro.outDir);
        if (!existsSync(map)) return;
        const xml = read(map);
        const dates = xml.includes('<lastmod>') ? new Map() : history(astro.outDir);
        for (const [, loc, date] of xml.matchAll(entries)) {
          const name = fileName(new URL(loc));
          const file = new URL(name, astro.outDir);
          if (existsSync(file)) previous.set(loc, { html: read(file), date: date || dates.get(name) });
        }
      },
      'astro:build:done'({ dir, pages, logger }) {
        const map = new URL('sitemap-0.xml', dir);
        const xml = read(map);
        const routes = new Set([...xml.matchAll(entries)].map(([, loc]) => new URL(loc).pathname));
        const isNoIndex = pathname => {
          const normalized = pathname.endsWith('/') ? pathname : pathname + '/';
          const file = new URL(fileName(new URL(normalized, site)), dir);
          return existsSync(file) && /<meta[^>]+name=["']robots["'][^>]+content=["'][^"']*noindex/i.test(read(file));
        };
        const indexableCount = pages.filter(p => !isNoIndex('/' + p.pathname)).length;
        if (routes.size !== indexableCount) throw Error('Sitemap and generated page counts differ');
        const today = new Date().toISOString().slice(0,10);
        let changed = 0;
        const updated = xml.replace(entries, (_, loc) => {
          const page = new URL(loc);
          if (page.origin !== site.origin || !page.pathname.endsWith('/')) throw Error('Invalid route: ' + loc);
          const file = new URL(fileName(page), dir);
          const original = read(file);
          const html = fixLinks(original, page, routes, config);
          if (html !== original) writeFileSync(file, html);
          const old = previous.get(loc);
          const unchanged = old?.html === html;
          if (!unchanged) changed++;
          const date = unchanged ? old.date : today;
          return '<url><loc>' + loc + '</loc>' + (date ? '<lastmod>' + date + '</lastmod>' : '');
        });
        writeFileSync(map, updated);
        logger.info(routes.size + ' pages checked, ' + changed + ' changed');
      }
    }
  };
}
