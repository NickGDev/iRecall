# sqlite-wasm + OPFS spike — how to run

1. `cd spike/store && npm install` (only dep: `@sqlite.org/sqlite-wasm`)
2. `node export-fixture.mjs` — writes `fixture.json` (100 real pages from the
   live iRecall DB, or 100 synthesized records if no DB exists; the script
   prints which it did)
3. Serve this directory over localhost — workers + module imports do not work
   over `file://`:
   ```
   cd spike/store && python3 -m http.server 8901
   ```
4. Open http://localhost:8901/ and click **Run**.

Results: status log on the page, metrics table in the DOM, and
`window.__SPIKE_RESULTS` in the console.

## OPFS / first-run notes

- OPFS works only in a dedicated worker on a secure context (localhost counts).
  No user permission prompt — it is origin-private storage. The preferred
  `opfs-sahpool` VFS needs no COOP/COEP headers; the classic `opfs` VFS needs
  cross-origin isolation, which plain `python3 -m http.server` does not give.
- Inspect the persisted file: DevTools > Application > Storage > OPFS (the
  file lives as `irecall-spike.sqlite3` in the origin's private file system).
- Each Run drops and recreates the tables in place (no file deletion needed).
- The sahpool VFS is exclusive: keep only one tab of this page open, or you
  can hit SQLITE_BUSY on the pool.
- `python3 -m http.server` serves `.wasm` as `application/octet-stream`; the
  emscripten glue falls back to non-streaming instantiate, so this is fine.
  If you see a MIME/instantiate error, switch to a server that sends
  `application/wasm`.
