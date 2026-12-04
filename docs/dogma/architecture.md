# Architecture dogma

Four processes, one machine. No cloud, ever.

> **Migration in progress (2026-12): extension-first.** The project is
> collapsing to a Chrome-extension-only product: SQLite WASM + OPFS storage
> and transformers.js embedding in an offscreen document, with the server
> shrinking to an optional ~300-line agent bridge (ingest with
> client-supplied vectors + FTS5/cosine search + MCP) so agents keep
> `search_history`. Tauri tray, Julia, onnxruntime-node, dashboard hosting,
> token auth, and the 5-target bundle matrix are being deleted. **Do not
> invest in server-authoritative features, native bundling, or
> server-side inference — see Ownership rules below.**

Current (v0.3.x, transitional):

```
Chrome ext (MV3)  →  server (Hono, 127.0.0.1:8787)  ←  tray (Tauri/Rust)
      ↑ sync 1min         ↓ SQLite WAL + FTS5            ↓ supervises
      └──────────────  MCP server (stdio) → agents      bundled node sidecar
```

Target:

```
Chrome ext (MV3) = source of truth (OPFS SQLite + FTS5, offscreen embedder)
      │  native messaging / localhost HTTP (optional, not configured = standalone)
      └──► agent bridge (~300 lines: store mirror + search) ← MCP stdio → agents
```

## Capture flow (extension → DB)

1. **Gates first** (content.ts): paused? blocked domain (server list +
   filterlist mirror)? password field? extracted text < 250 chars? → skip
   silently at the source.
2. **Buffer**: serialized enqueue chain, seq-keyed items in
   `storage.session`, MAX_BUFFER 50 drop-oldest. Flush at batch ≥ 5 or
   30 s; scroll-growth re-capture on 60 s poll (≥ 1500 char growth).
3. **Ingest sink** (`server/src/store.ts`) — ALL policy lives here:
   recording gate (`recording_off_at` timestamp, not boolean),
   focus-rule verdicts (julia early gate → keyword-first keep → embedding
   verdict), dedup, same-URL supersede (older row gets `supersededBy`).
   *Migration: this policy layer moves into the extension (ingest into
   the OPFS store; the julia gate is dropped — keyword-first + embedding
   verdict stay; the extension embeds before sync).*
4. **Embed drain**: 3 attempts then drop+log; hourly backfill sweeps
   un-embedded pages. Embeddings only, never at capture time.

## Search

Hybrid: SQLite FTS5 bm25 ⊕ brute-force cosine KNN over `page_vectors`
blobs (vec_distance_cosine scalar fn — **vec0 vtable is broken with this
better-sqlite3/sqlite-vec build; don't "fix" it back**).
*Migration: the wasm build has no vec extension and doesn't need one —
the KNN leg becomes JS brute force over Float32Array blobs, same
complexity as this full scan (spike/RESULTS.md; ~200 ms at 100k vectors).* Reciprocal rank
fusion, then `annotate()` (ageDays, stale > 90 d, supersededBy, decay
~30 d half-life), then normalized `score` (rank/maxRank POST-annotate —
never filter on raw RRF rank, ratios are flat ~0.98). Vec leg has a
relevance floor: distance ≥ 0.85 = unrelated (embedder-specific; see
models.md). Filters (domain/since/until/category/minScore) apply to both
legs; the www. prefix is stripped on both sides of domain matches.

## Ownership rules

**During migration the direction of authority is flipping. Build accordingly:**

- **Extension is becoming the source of truth.** Target end-state: the OPFS
  SQLite store in the extension holds pages, vectors, focus rules, blocklist,
  retention rules and the recording flag. The server becomes an **optional
  agent bridge** — a one-way mirror of the corpus (ingest accepts
  client-supplied vectors, the extension embeds; FTS5+cosine+RRF search;
  MCP clients unchanged). Not configured → the extension is fully standalone.
  Bridge sync is best-effort: the extension re-syncs on connect and deletes
  propagate as tombstones.
- **Until the storage port lands**, the v0.3.x rules below still describe
  runtime behavior — but treat them as transitional, not a design
  commitment. Do not add new server-authoritative state; new
  user-facing state goes in the extension.
- **MCP is a thin HTTP client** of the server. It never imports store.ts —
  that boundary keeps the API honest for non-Node clients. This rule
  survives the migration (bridge keeps the same HTTP shape).
- **Do not invest in (deletion list):** Tauri tray / `src-tauri`, Julia
  model or onnxruntime-node inference, dashboard hosting from the server,
  token-file auth, the 5-OS release bundle matrix, LaunchAgent installs.
  The extension ships the model inside its package (PRIVACY.md promises
  zero third-party requests) — never fetch models at runtime.
- **Trust boundaries survive the migration unchanged**: captured page
  content is untrusted third-party text (fencing + truncation stay), and
  `teach_page` stays a confirm-first write path.

v0.3.x transitional rules (still true at runtime today):

- **Server is the single source of truth**: recording flag, blocklist
  (`blocked_domains`), focus rules, retention rules (settings KV), filter
  stats, extension last-seen. Extension + tray + dashboard poll/mirror;
  nothing authoritative lives in the extension.
- **Tray supervisor**: polls /health → /config every 5 s; if the port is
  already served it adopts (external mode — no spawn, no kill); otherwise
  spawns the bundled node sidecar and respawns on death. This adoption is
  what makes dev-LaunchAgent + installed-app coexist peacefully. Don't
  make it kill the port owner.

## Trust boundaries

- Token (`server/.token`, 0600) defends against *web pages* (DNS
  rebinding closed by Host allowlist), not local processes. Same machine
  = trusted. `/bootstrap` hands the token to any local caller on purpose.
- Captured page content is **untrusted third-party text** that may contain
  prompt-injection. MCP envelopes label it, forgeable fence sentinels are
  stripped, `get_page` truncates at 20k chars. Keep all three.
- `teach_page` is a write path — agents should confirm with their user
  before calling it.
