// Export 100 real pages from the live iRecall DB into fixture.json for the
// sqlite-wasm spike; no DB found -> synthesize plausible records. better-sqlite3
// resolves from the repo root's node_modules; the source DB opens read-only.
import { createRequire } from 'node:module';
import { existsSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const require = createRequire('/Users/nick/dev/recall/package.json');
const Database = require('better-sqlite3');

const DB_CANDIDATES = [
  '/Users/nick/Library/Application Support/iRecall/irecall.db',
  '/Users/nick/dev/recall/server/data/irecall.db',
];
const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const fixture = {
  url: null, domain: null, title: null, content: null, excerpt: null,
  byline: null, dwell_ms: 0, captured_at: 0, content_hash: null, url_day_hash: null,
};

function hashPage(p) {
  p.content_hash = sha256(p.content);
  const day = new Date(p.captured_at).toISOString().slice(0, 10);
  p.url_day_hash = sha256(`${p.url}|${p.content_hash}|${day}`); // store.ts ingest()
  return p;
}

function fromDb(dbPath) {
  let db;
  let rw = false;
  try {
    db = new Database(dbPath, { readonly: true });
  } catch {
    // Readonly open of a WAL db needs writable -shm/-wal; when the live
    // server holds the DB it can fail. Fallback is read-write but only
    // SELECTs are ever issued — the server remains the only writer.
    rw = true;
    db = new Database(dbPath);
  }
  console.error(`opened ${dbPath} (${rw ? 'read-write fallback, SELECT-only' : 'readonly'})`);
  const rows = db
    .prepare(
      `SELECT url, domain, title, content, excerpt, byline, dwell_ms, captured_at
       FROM pages WHERE content IS NOT NULL AND length(content) >= 250
       ORDER BY RANDOM() LIMIT 500`
    )
    .all()
    .slice(0, 100)
    .map((r) => hashPage({ ...fixture, ...r, content: r.content.slice(0, 12000) }));
  db.close();
  return rows;
}

function synth(n) {
  const domains = ['en.wikipedia.org', 'arstechnica.com', 'www.nytimes.com', 'github.blog',
    'medium.com', 'www.theverge.com', 'www.nature.com', 'www.reuters.com',
    'news.ycombinator.com', 'css-tricks.com'];
  const topics = [
    ['SQLite in the browser', 'WebAssembly, virtual file systems, and why embedded databases are moving client-side.'],
    ['Search ranking at personal scale', 'bm25, recency decay, and hybrid merges over a few thousand documents.'],
    ['Vector search without a server', 'Brute-force cosine scans beat approximate indexes until roughly a million rows.'],
    ['Extension storage options', 'IndexedDB, OPFS, chrome.storage - limits, durability, and locking behavior.'],
    ['Full-text search internals', 'Inverted indexes, positional lists, and phrase queries in FTS5.'],
    ['Durable workers', 'Sync access handles, file locks, and what happens when two tabs open one file.'],
    ['Schema design for captures', 'Hashes for dedup, day buckets for history, external-content FTS tables.'],
    ['Benchmarking honestly', 'Warm caches, percentiles, and why 100-row micro-benchmarks lie at 100k rows.'],
  ];
  const sentences = [
    'The implementation turned out to be smaller than expected once the edge cases were pinned down.',
    'Persistence was the sticking point: every candidate store failed in some load-bearing way.',
    'Measurements at this scale are dominated by constant factors rather than algorithmic ones.',
    'A single writer and many readers keeps the concurrency model simple enough to reason about.',
    'The trick is to keep the hot path boring and push complexity to the edges of the system.',
    'Latency held steady across repeated runs once the first-run allocation cost was amortized.',
    'Anything that survives a browser restart without a migration script is worth keeping.',
  ];
  const out = [];
  for (let i = 0; i < n; i++) {
    const [title, lede] = topics[i % topics.length];
    const domain = domains[i % domains.length];
    const target = 500 + Math.floor(Math.random() * 11500);
    let content = `${title}. ${lede} `;
    while (content.length < target) content += sentences[(i + content.length) % sentences.length] + ' ';
    content = content.slice(0, target);
    const url = `https://${domain}/articles/${title.toLowerCase().replace(/[^a-z]+/g, '-')}-${i}`;
    const capturedAt = Date.now() - Math.floor(Math.random() * 90 * 86_400_000);
    out.push(hashPage({
      ...fixture, url, domain, title, content, excerpt: lede.slice(0, 200),
      byline: 'A. Reporter', dwell_ms: 3_000 + Math.floor(Math.random() * 120_000),
      captured_at: capturedAt,
    }));
  }
  return out;
}

const dbPath = DB_CANDIDATES.find((p) => existsSync(p));
const pages = dbPath ? fromDb(dbPath) : synth(100);
console.log(dbPath ? `exported ${pages.length} real pages from ${dbPath}`
  : 'NO irecall.db found in either candidate location - synthesized 100 plausible article records instead');
writeFileSync(new URL('./fixture.json', import.meta.url), JSON.stringify(pages));
console.log(`wrote fixture.json (${pages.length} records)`);
