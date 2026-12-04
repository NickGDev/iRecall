# Embed latency spike

```sh
cd spike/embed && python3 -m http.server 8902
```

Open http://localhost:8902/ , click **run**. Results also land in `window.__SPIKE_RESULTS`.

- First run downloads ~50MB model (granite q8 + tokenizer) into Cache Storage; reload + rerun is cache-warm.
- WebGPU path needs Chrome 113+ (and a GPU adapter); falls back to wasm automatically.
- Plain `http.server` sends no COOP/COEP headers, so `crossOriginIsolated` is false — ORT wasm runs single-threaded here. Expect wasm timings on this page to be pessimistic vs a properly-isolated context.
- If `spike/store/fixture.json` is missing, the worker embeds 20 synthetic texts and says so in the results table.
