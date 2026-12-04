// Spike worker: sqlite-wasm + OPFS persistence + insert/search perf at
// 100-page scale. Runs only from index.html (dedicated worker). Schema mirrors
// server/src/store.ts. Bare-specifier imports don't resolve in a browser
// without a bundler, so the package file is imported by relative path.
import sqlite3InitModule from './node_modules/@sqlite.org/sqlite-wasm/dist/index.mjs';

const DIMS = 384; // EMBED_DIM from server/src/embeddings.ts
const DB_PATH = '/irecall-spike.sqlite3';
const post = (type, extra) => self.postMessage({ type, ...extra });
const log = (msg) => post('log', { msg });
const pct = (xs, p) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))];
const round1 = (x) => Math.round(x * 100) / 100;

// Random unit-normalized 384-dim vector. Stored like store.ts toBlob(): raw
// little-endian Float32 bytes in a BLOB (bind via Uint8Array view).
function randVec() {
  const v = new Float32Array(DIMS);
  let norm = 0;
  for (let i = 0; i < DIMS; i++) { v[i] = Math.random() * 2 - 1; norm += v[i] * v[i]; }
  const s = Math.sqrt(norm);
  for (let i = 0; i < DIMS; i++) v[i] /= s;
  return v;
}

self.onmessage = async ({ data }) => {
  if (data.type !== 'run') return;
  try {
    const sqlite3 = await sqlite3InitModule();
    const { oo1, capi } = sqlite3;
    // OPFS VFSs only exist inside a dedicated worker. This build does NOT
    // auto-register 'opfs-sahpool' — it must be installed explicitly
    // (installOpfsSAHPoolVfs, sync access handles, no COOP/COEP needed).
    // The classic 'opfs' VFS proxies through a SharedArrayBuffer and needs
    // cross-origin isolation, so only try it when that is available.
    const dedicated = typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope;
    const sabOk = typeof SharedArrayBuffer !== 'undefined' && typeof Atomics !== 'undefined';
    let vfs = null;
    if (dedicated && typeof sqlite3.installOpfsSAHPoolVfs === 'function') {
      try {
        const pool = await sqlite3.installOpfsSAHPoolVfs();
        if (pool && typeof pool.registerVfs === 'function') pool.registerVfs();
      } catch (e) {
        log(`sahpool install failed: ${e.message}`);
      }
    }
    if (dedicated && capi.sqlite3_vfs_find('opfs-sahpool')) vfs = 'opfs-sahpool';
    else if (dedicated && sabOk && capi.sqlite3_vfs_find('opfs')) vfs = 'opfs';
    if (!vfs) log(`WARNING: no usable OPFS VFS (dedicated worker: ${dedicated}, SharedArrayBuffer: ${sabOk}) — using :memory:, persistence check vacuous`);

    const pages = await (await fetch('./fixture.json')).json();
    log(`sqlite ${sqlite3.version.libVersion}, vfs=${vfs ?? ':memory:'}, fixture=${pages.length} pages`);

    const open = () => new oo1.DB(vfs ? DB_PATH : ':memory:', 'ct', vfs || undefined);
    const q = (h, sql, bind) => {
      const s = h.prepare(sql);
      try {
        if (bind !== undefined) s.bind(bind);
        const out = [];
        while (s.step()) out.push(s.get([]));
        return out;
      } finally { s.finalize(); }
    };
    const db = open();
    // Fresh run: drop + recreate instead of removing the OPFS file (no shared
    // remove API across VFSs). Schema mirrors store.ts SCHEMA (subset).
    db.exec(`
      DROP TABLE IF EXISTS page_vectors;
      DROP TRIGGER IF EXISTS pages_ai; DROP TRIGGER IF EXISTS pages_ad;
      DROP TABLE IF EXISTS pages_fts; DROP TABLE IF EXISTS pages;
      CREATE TABLE pages (
        id INTEGER PRIMARY KEY, url TEXT NOT NULL, domain TEXT NOT NULL,
        title TEXT, content TEXT NOT NULL, excerpt TEXT, byline TEXT,
        dwell_ms INTEGER NOT NULL DEFAULT 0, captured_at INTEGER NOT NULL,
        content_hash TEXT NOT NULL, url_day_hash TEXT NOT NULL UNIQUE
      );
      CREATE INDEX idx_pages_domain ON pages(domain);
      CREATE INDEX idx_pages_captured_at ON pages(captured_at);
      CREATE INDEX idx_pages_url_hash ON pages(url, content_hash);
      CREATE VIRTUAL TABLE pages_fts USING fts5(title, content, content='pages', content_rowid='id');
      CREATE TRIGGER pages_ai AFTER INSERT ON pages BEGIN
        INSERT INTO pages_fts(rowid, title, content) VALUES (new.id, new.title, new.content);
      END;
      CREATE TRIGGER pages_ad AFTER DELETE ON pages BEGIN
        INSERT INTO pages_fts(pages_fts, rowid, title, content) VALUES ('delete', old.id, old.title, old.content);
      END;
      CREATE TABLE page_vectors (
        page_id INTEGER PRIMARY KEY REFERENCES pages(id) ON DELETE CASCADE,
        embedding BLOB NOT NULL
      );
    `);

    const insPage = db.prepare(
      'INSERT INTO pages (url,domain,title,content,excerpt,byline,dwell_ms,captured_at,content_hash,url_day_hash) VALUES (?,?,?,?,?,?,?,?,?,?)'
    );
    const insVec = db.prepare('INSERT INTO page_vectors (page_id, embedding) VALUES (?, ?)');
    const t0 = performance.now();
    db.exec('BEGIN');
    for (const p of pages) {
      // oo1 Stmt has no .run() — bind(array) + step + reset. id via
      // last_insert_rowid() (INTEGER PRIMARY KEY autoassign).
      insPage.bind([p.url, p.domain, p.title, p.content, p.excerpt, p.byline,
        p.dwell_ms, p.captured_at, p.content_hash, p.url_day_hash]);
      insPage.step();
      insPage.reset(true);
      const id = q(db, 'SELECT last_insert_rowid()')[0][0];
      insVec.bind([id, new Uint8Array(randVec().buffer)]);
      insVec.step();
      insVec.reset(true);
    }
    db.exec('COMMIT');
    const insertMs = round1(performance.now() - t0);
    log(`inserted ${pages.length} pages + vectors in ${insertMs} ms`);

    // 20 FTS searches, terms sampled from fixture titles + content heads.
    const words = new Set();
    for (const p of pages) {
      for (const w of `${p.title || ''} ${p.content.slice(0, 600)}`.toLowerCase().split(/[^a-z]+/)) {
        if (w.length > 4) words.add(w);
      }
    }
    const terms = [...words].sort(() => Math.random() - 0.5).slice(0, 20);
    const ftsSql = `SELECT p.id, p.title, bm25(pages_fts) AS rank
                    FROM pages_fts JOIN pages p ON p.id = pages_fts.rowid
                    WHERE pages_fts MATCH ? ORDER BY bm25(pages_fts) LIMIT 10`;
    const ftsTimes = [];
    let ftsHits = 0;
    for (const term of terms) {
      const t = performance.now();
      ftsHits += q(db, ftsSql, [`"${term}"`]).length;
      ftsTimes.push(performance.now() - t);
    }
    log(`fts: ${terms.length} queries (bm25 top-10), ${ftsHits} total hits`);

    // 20 brute-force cosine KNN scans; vectors are unit-normalized so
    // dot product = cosine similarity. Top-10 per query.
    const vecRows = q(db, 'SELECT page_id, embedding FROM page_vectors');
    const ids = vecRows.map((r) => r[0]);
    const mats = vecRows.map((r) =>
      new Float32Array(r[1].buffer.slice(r[1].byteOffset, r[1].byteOffset + r[1].byteLength)));
    const knnTimes = [];
    for (let i = 0; i < 20; i++) {
      const qv = randVec();
      const t = performance.now();
      const scored = mats.map((m, j) => {
        let d = 0;
        for (let k = 0; k < DIMS; k++) d += m[k] * qv[k];
        return [ids[j], d];
      });
      scored.sort((a, b) => b[1] - a[1]);
      knnTimes.push(performance.now() - t);
    }
    log(`knn: brute-force top-10 over ${mats.length} vectors x 20 queries`);

    // Persistence proof: close, reopen from OPFS, count rows.
    db.close();
    const db2 = open();
    const reopenRowCount = q(db2, 'SELECT COUNT(*) FROM pages')[0][0];
    db2.close();

    const results = {
      vfs: vfs ? 'opfs' : 'memory',
      insertMs,
      ftsP50: round1(pct(ftsTimes, 0.5)),
      ftsP95: round1(pct(ftsTimes, 0.95)),
      knnP50: round1(pct(knnTimes, 0.5)),
      knnP95: round1(pct(knnTimes, 0.95)),
      reopenRowCount,
      dims: DIMS,
    };
    log('done — results also exposed as window.__SPIKE_RESULTS');
    post('results', { results });
  } catch (e) {
    log('stack: ' + ((e && e.stack) || '').split('\n').slice(0, 5).join(' | '));
    post('error', { msg: (e && e.message) || String(e) });
  }
};
