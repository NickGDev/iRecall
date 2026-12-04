# Spike results — extension-first migration validation (2026-12-04)

Verdict: **both green.** Storage port via SQLite WASM + OPFS and in-browser
embedding both validated at personal scale. Proceed with the port.

## Store spike (`store/`)

100 real pages from the live DB (`store/fixture.json` — local-only, see
`spike/.gitignore`), Chrome, sqlite-wasm 3.54.1, VFS `opfs-sahpool`:

| metric | value |
|---|---|
| insert 100 pages + FTS triggers + 384-dim vector blobs (1 txn) | 96.5 ms |
| FTS5 bm25 top-10 (20 queries) | p50 0.9 ms / p95 2.8 ms |
| brute-force cosine KNN top-10 over 100×384 (20 queries) | p50 0.1 ms / p95 0.2 ms |
| close → reopen from OPFS row count | 100 ✓ |

- OPFS persistence works via `opfs-sahpool` with **no COOP/COEP headers** —
  sync access handles, dedicated worker only. This was the key unknown; the
  classic `opfs` VFS (SAB proxy) is the one that needs cross-origin
  isolation, and this build doesn't even register either VFS until
  `sqlite3.installOpfsSAHPoolVfs()` is called explicitly.
- FTS5 is compiled into the wasm build ✓ (external-content + triggers
  ported verbatim from `server/src/store.ts`).
- No vec extension in wasm — KNN stays JS brute force (same complexity as
  the server's scalar-fn scan; ~0.2 ms at 100 rows ⇒ ~200 ms at 100k,
  fine idle-gated).
- sahpool is exclusive-pool: one client at a time (second tab = SQLITE_BUSY).
  Production implication: a single dedicated worker owns the DB; everything
  else messages it.

## Embed spike (`embed/`)

Same 100 real pages, transformers.js 3.7.5 from CDN, production parity
(AutoModel+AutoTokenizer, q8, 12k-char cap, max_length 2048, batch 1):

| metric | value |
|---|---|
| device | wasm (WebGPU detected but q8 path rejected → fallback) |
| embed p50 / p95 | **817 ms / 4307 ms** |
| small pages (≤2k chars) | 70–550 ms |
| max pages (12k chars) | ~4.3 s |
| sanity | dims 384 ✓, self-sim 1.0 ✓, related 0.96 > unrelated 0.68 ✓ |
| cache | Cache Storage (`transformers-cache`); second run warm |

- Target <5 s/page met on the **pessimistic** path: single-threaded wasm,
  no cross-origin isolation (plain static server). A day's browsing
  (~100–200 pages) drains in a few idle minutes; chunk per alarm tick.
- Production home is an offscreen document + dedicated worker (same context
  shape as this harness). WebGPU is opportunistic — q8 kernels may need
  fp16/fp32 on webgpu; not required for the target.
- Bundle the model in the package (PRIVACY.md: zero third-party requests);
  no runtime fetch.

## Production decisions locked by this spike

1. Storage = SQLite WASM + `opfs-sahpool` VFS in a dedicated DB worker;
   `store.ts` schema/search ports near-verbatim (FTS5 + triggers + blobs).
2. Embedder = transformers.js q8 granite in offscreen doc, wasm baseline,
   WebGPU opportunistic; drains chunked under `chrome.alarms` + `chrome.idle`.
3. KNN = JS brute force over Float32Array blobs (no ANN needed at personal scale).

Rerun: `python3 -m http.server 8900` from repo root →
`/spike/store/` and `/spike/embed/`. Fixture: `node store/export-fixture.mjs`.
