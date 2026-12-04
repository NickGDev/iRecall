// Spike: granite-embedding-small-english-r2 latency in the browser via transformers.js.
// Mirrors server/src/embeddings.ts: AutoModel+AutoTokenizer (ONNX graph emits
// sentence_embedding directly, no pooling), dtype q8, 12000-char cap, max_length 2048.
import { AutoModel, AutoTokenizer, Tensor, env } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.7.5';

// Avoid a wasted HEAD request for ./models/<id> that 404s on a static server.
env.allowLocalModels = false;

const MODEL_ID = 'onnx-community/granite-embedding-small-english-r2-ONNX';
const MAX_CHARS = 12000;
const TOK_OPTS = { padding: true, truncation: true, max_length: 2048 };
const progress = (msg) => self.postMessage({ type: 'progress', msg });

// Heuristic for "cache-warm": transformers.js stores model files in Cache Storage
// under the name 'transformers-cache'. Entries present before load == warm.
async function cacheState() {
  try {
    const keys = await (await caches.open('transformers-cache')).keys();
    return { warm: keys.length > 0, entries: keys.length };
  } catch {
    return { warm: false, entries: 0 };
  }
}

// Download (or cache-read) model files + create ORT session. Timed.
async function load(device) {
  const seen = new Map();
  const onProgress = (p) => {
    if (p.status !== 'progress' || !p.file || !p.total) return;
    const pc = Math.round((p.loaded / p.total) * 100);
    if (!seen.has(p.file) || pc - seen.get(p.file) >= 10) { seen.set(p.file, pc); progress('download ' + p.file + ' ' + pc + '%'); }
  };
  const t0 = performance.now();
  const tokenizer = await AutoTokenizer.from_pretrained(MODEL_ID, { progress_callback: onProgress });
  const model = await AutoModel.from_pretrained(MODEL_ID, { dtype: 'q8', device, progress_callback: onProgress });
  return { tokenizer, model, loadMs: performance.now() - t0 };
}

// One text, batch 1 — same shape as production embedOne(). Normalized vector + ms.
async function embedOnce(model, tokenizer, device, text) {
  const inputs = await tokenizer([text.slice(0, MAX_CHARS)], TOK_OPTS);
  if (device === 'webgpu') {
    for (const k of Object.keys(inputs)) {
      if (inputs[k] instanceof Tensor) inputs[k] = await inputs[k].to('webgpu');
    }
  }
  const t0 = performance.now();
  const out = await model(inputs);
  const ms = performance.now() - t0;
  return { vec: Float32Array.from(out.sentence_embedding.normalize().tolist()[0]), ms };
}

const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
const cos = (a, b) => dot(a, b) / (Math.sqrt(dot(a, a)) * Math.sqrt(dot(b, b)));
const pctile = (arr, p) => { const s = [...arr].sort((a, b) => a - b); return s[Math.max(0, Math.min(s.length - 1, Math.ceil(p * s.length) - 1))]; };

// 20 synthetic articles, varied topics and lengths. Longest ones exceed MAX_CHARS
// on purpose so the 12000-char slice (same as production) is exercised.
function syntheticPages() {
  const topics = [
    ['sourdough baking', 'How to bake sourdough bread at home', 'A healthy sourdough starter doubles in size within hours of feeding.'],
    ['marathon training', 'Marathon training plans for beginners', 'Building base mileage before speedwork keeps marathon training sustainable.'],
    ['houseplants', 'Caring for low-light houseplants', 'Snake plants tolerate neglect and dim corners better than most houseplants.'],
    ['astrophotography', 'Getting started with astrophotography', 'A star tracker and a fast wide lens matter more than the camera body for astrophotography.'],
    ['bike maintenance', 'Basic bicycle maintenance at home', 'A drivetrain cleaned and relubed every few hundred miles shifts like new.'],
    ['coffee brewing', 'Dialing in pour-over coffee', 'Grind size and water temperature control extraction more than any recipe tweak.'],
    ['personal finance', 'Budgeting without spreadsheets', 'Automating savings on payday beats tracking every coffee purchase by hand.'],
    ['chess improvement', 'How to get better at chess', 'Studying your own lost games teaches more than grinding endless tactics puzzles.'],
    ['guitar practice', 'A daily guitar practice routine', 'Fifteen focused minutes on transitions beats an hour of noodling.'],
    ['index investing', 'Index investing for the long run', 'Low-cost index funds win because fees compound against you every year.'],
    ['sailing basics', 'Sailing fundamentals for new sailors', 'Reading wind on the water tells you when a gust is about to hit the sails.'],
    ['pottery', 'An introduction to wheel-thrown pottery', 'Centering the clay is the whole game when you are learning to throw pots.'],
    ['knitting', 'Reading knitting patterns', 'Cable abbreviations look dense until you knit one swatch with the chart in front of you.'],
    ['backpacking', 'Lightweight backpacking gear basics', 'Cutting pack weight starts with the big three: shelter, sleep system, and pack.'],
    ['espresso', 'Home espresso without breaking the bank', 'A consistent grinder matters more than the machine for repeatable espresso shots.'],
    ['vegetable gardening', 'Planning a backyard vegetable garden', 'Succession planting keeps beds producing from last frost to first frost.'],
    ['amateur astronomy', 'Stargazing with a small telescope', 'Learn the bright constellations first and star-hopping to galaxies becomes easy.'],
    ['dog training', 'Positive-reinforcement dog training', 'Short training sessions with high-value treats outlast any correction-based method.'],
    ['fermentation', 'Making kimchi and sauerkraut at home', 'Salt ratio is the only number that really matters in vegetable fermentation.'],
    ['language learning', 'Comprehensible input for language learning', 'Listening to stories you mostly understand builds vocabulary faster than flashcard drills.'],
  ];
  return topics.map(([topic, title, first], i) => ({
    title,
    text: (first + ' This section adds practical detail about ' + topic + ' for readers who want the full picture.').repeat(i * 4 + 1),
  }));
}

async function loadPages() {
  try {
    const res = await fetch('../store/fixture.json');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const pages = await res.json();
    if (!Array.isArray(pages) || pages.length === 0) throw new Error('empty or malformed fixture');
    return {
      pages: pages.slice(0, 100).map((p) => ({ title: p.title || p.url || 'page', text: String(p.content ?? '') })),
      source: 'fixture.json (n=' + Math.min(pages.length, 100) + ')',
    };
  } catch (e) {
    const pages = syntheticPages();
    return { pages, source: 'synthetic n=20 (fixture.json unavailable: ' + e.message + ')' };
  }
}

const SANITY_TEXTS = [
  'Preheat the oven to 450 degrees and bake the sourdough loaf on a hot stone until the crust is deep brown.',
  'Bake your sourdough bread in a very hot oven, ideally on a baking stone, until the crust turns deep brown.',
  'The point guard called an isolation at the top of the key and drove past his defender for a contested layup.',
];

function sanity(vecs) {
  const selfSim = cos(vecs[0], vecs[0]);
  const relatedSim = cos(vecs[0], vecs[1]);
  const unrelatedSim = cos(vecs[0], vecs[2]);
  return {
    selfSim: +selfSim.toFixed(4), relatedSim: +relatedSim.toFixed(4), unrelatedSim: +unrelatedSim.toFixed(4),
    ok: vecs[0].length === 384 && Math.abs(selfSim - 1) < 0.01 && relatedSim > unrelatedSim,
  };
}

async function main() {
  const gpuDetected = !!navigator.gpu;
  let device = navigator.gpu ? 'webgpu' : 'wasm';
  progress('navigator.gpu: ' + gpuDetected + ' -> trying ' + device + ' (wasm fallback on failure)');
  const cache = await cacheState();
  progress('Cache Storage "transformers-cache": ' + cache.entries + ' entries -> ' + (cache.warm ? 'cache-warm' : 'cold (first run downloads model)'));

  let runner;
  try {
    runner = await load(device);
  } catch (e) {
    if (device !== 'webgpu') throw e;
    // WebGPU can fail at session load too, not just first execution.
    progress('webgpu load failed (' + String(e.message).slice(0, 140) + ') -> reloading on wasm');
    device = 'wasm';
    runner = await load(device);
  }
  progress('model+tokenizer ready in ' + Math.round(runner.loadMs) + ' ms on ' + device);
  try {
    await embedOnce(runner.model, runner.tokenizer, device, 'Warmup pass so the first timed embed is steady-state.');
  } catch (e) {
    if (device !== 'webgpu') throw e;
    // Some webgpu failures only surface on first execution, not at session load.
    progress('webgpu execution failed (' + String(e.message).slice(0, 140) + ') -> reloading on wasm');
    device = 'wasm';
    runner = await load(device);
    await embedOnce(runner.model, runner.tokenizer, device, 'Warmup pass so the first timed embed is steady-state.');
  }

  const sanityVecs = [];
  for (const t of SANITY_TEXTS) sanityVecs.push((await embedOnce(runner.model, runner.tokenizer, device, t)).vec);
  const checks = sanity(sanityVecs);
  progress('sanity: dim=' + sanityVecs[0].length + ' self=' + checks.selfSim + ' related=' + checks.relatedSim +
    ' unrelated=' + checks.unrelatedSim + ' -> ' + (checks.ok ? 'PASS' : 'FAIL'));

  const { pages, source } = await loadPages();
  progress('embedding ' + pages.length + ' pages, batch 1, cap ' + MAX_CHARS + ' chars');
  const perPage = [];
  for (const p of pages) {
    const r = await embedOnce(runner.model, runner.tokenizer, device, p.text);
    perPage.push({ title: p.title, chars: Math.min(p.text.length, MAX_CHARS), ms: +r.ms.toFixed(1) });
    progress('  ' + perPage.length + '/' + pages.length + '  ' + r.ms.toFixed(0) + ' ms  ' + p.title.slice(0, 50));
  }
  const times = perPage.map((p) => p.ms);
  progress('p50=' + pctile(times, 0.5).toFixed(0) + 'ms  p95=' + pctile(times, 0.95).toFixed(0) + 'ms');
  self.postMessage({
    type: 'done',
    results: {
      device, gpuDetected, modelLoadMs: Math.round(runner.loadMs), cacheWarm: cache.warm,
      embedP50: Math.round(pctile(times, 0.5)), embedP95: Math.round(pctile(times, 0.95)),
      dims: sanityVecs[0].length, sanity: checks, source, nPages: pages.length, perPage,
    },
  });
}

// Run is triggered by the page's "run" button (postMessage('start')), not at
// module load; guard against a second concurrent run.
self.onmessage = (e) => {
  if (e.data !== 'start' || self.__running) return;
  self.__running = true;
  main()
    .catch((err) => self.postMessage({ type: 'error', msg: String((err && err.stack) || err) }))
    .finally(() => { self.__running = false; });
};
