import { api, costListeners, emitCall, resultError } from "../api.js";
import { frameDb } from "./audio.js";
// Whisper speech recognition in the browser via transformers.js.
// The model downloads once from Hugging Face and is cached by the browser.
// The audio itself never leaves the computer.

let asrPromise = null;
let asrModel = null;

// A download cut off part-way, or a damaged copy in the browser's cache, makes Firefox stop with
// "The operation was aborted". In that case clear the saved model and download it once more.
const isCancelled = (e) => e?.name === "AbortError" || e?.name === "NetworkError" || /operation was aborted|NetworkError|Failed to fetch/i.test(String(e?.message || e));
export async function loadASR(modelId = "Xenova/whisper-small.en", onProgress) {
  if (window.__SVS_MOCK_ASR) return window.__SVS_MOCK_ASR; // test hook
  if (asrPromise && asrModel === modelId) return asrPromise;
  asrModel = modelId;
  asrPromise = (async () => {
    try { return await loadOnce(modelId, onProgress); }
    catch (e) {
      if (!isCancelled(e)) throw e;
      console.warn("Speech model load was cut off; clearing the saved copy and downloading again", e);
      try { await caches.delete("transformers-cache"); } catch {}
      try { return await loadOnce(modelId, onProgress); }
      catch (e2) {
        if (!isCancelled(e2)) throw e2;
        throw new Error("The speech model couldn't be downloaded (the download kept getting cut off). Check the internet connection, " +
          "turn off private browsing if it's on, and try again; or ask an admin to switch transcription to Google Speech-to-Text.");
      }
    }
  })();
  asrPromise.catch(() => { asrPromise = null; });
  return asrPromise;
}

async function loadOnce(modelId, onProgress) {
  {
    const { pipeline, env } = await import("/vendor/transformers/transformers.min.js");
    env.allowLocalModels = false;
    env.backends.onnx.wasm.wasmPaths = "/vendor/transformers/";
    const files = {};
    const progress_callback = (p) => {
      if (p.status === "progress" && p.total) {
        files[p.file] = [p.loaded, p.total];
        const vals = Object.values(files);
        onProgress?.(vals.reduce((a, v) => a + v[0], 0) / vals.reduce((a, v) => a + v[1], 0));
      }
    };
    const make = (device) => pipeline("automatic-speech-recognition", modelId, device === "webgpu"
      ? { device, dtype: { encoder_model: "fp32", decoder_model_merged: "fp32" }, progress_callback }
      : { device: "wasm", dtype: "q8", progress_callback });
    // The GPU path is fast in Chrome and Edge. Firefox's WebGPU can crash the speech engine outright
    // ("Aborted()"), and a crashed engine can't be reused on that page, so Firefox (and any browser where
    // the GPU path has crashed before) uses the CPU path.
    let device = "wasm";
    const gpuOk = !/firefox/i.test(navigator.userAgent) && memo("get") !== "wasm";
    try { if (gpuOk && navigator.gpu && (await navigator.gpu.requestAdapter())) device = "webgpu"; } catch {}
    let pipe;
    try { pipe = await make(device); }
    catch (e) {
      if (device === "wasm") throw engineError(e);
      memo("set");
      if (isAbort(e)) throw new Error("The speech model crashed on this computer's graphics card. Reload the page and press Start again; it will use the processor from now on.");
      device = "wasm"; pipe = await make("wasm");
    }

    // Some browsers stall on the GPU path. If the first piece takes too long there, switch to the CPU path.
    let first = true;
    const run = async (samples) => {
      const out = await pipe(samples, { return_timestamps: false });
      return String(out.text || "").trim();
    };
    return async (samples16k) => {
      if (!first || device === "wasm") return run(samples16k);
      first = false;
      const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error("gpu-timeout")), 90_000));
      try { return await Promise.race([run(samples16k), timeout]); }
      catch (e) {
        if (e.message !== "gpu-timeout") { memo("set"); throw isAbort(e) ? new Error("The speech model crashed on this computer's graphics card. Reload the page and press Start again; it will use the processor from now on.") : e; }
        memo("set");
        device = "wasm";
        pipe = await make("wasm");
        return run(samples16k);
      }
    };
  }
}

// Remembers (per browser) that the GPU path failed, so later runs go straight to the CPU path.
function memo(op) {
  try { if (op === "set") localStorage.setItem("svs-asr-device", "wasm"); else return localStorage.getItem("svs-asr-device"); } catch {}
  return null;
}
const isAbort = (e) => /abort/i.test(String(e?.message || e));
function engineError(e) {
  if (!isAbort(e)) return e;
  return new Error("The in-browser speech model crashed while loading (often this browser running out of memory). Reload the page and try again; " +
    "if it happens again, pick a smaller Whisper model in Settings, try Chrome or Edge, or ask an admin to switch transcription to Google Speech-to-Text.");
}

// ---------- Google Cloud Speech-to-Text (metered, through the site) ----------
const SR = 16000;
const MAX_PIECE = 55; // seconds; Google's Recognize takes under a minute per request

function toBase64(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

// Splits 16 kHz samples into pieces of at most 55 s, cutting at the quietest 0.3 s in the last 20 s
// of each piece so no word is cut in half.
export function splitForUpload(samples, sr = SR, maxSec = MAX_PIECE) {
  const db = frameDb(samples, sr); // 10 ms frames
  const dur = samples.length / sr, pieces = [];
  let cur = 0;
  while (dur - cur > maxSec) {
    const from = Math.floor((cur + maxSec - 20) * 100), to = Math.floor((cur + maxSec) * 100) - 30;
    let best = to, bestDb = Infinity;
    for (let i = from; i <= to; i++) {
      let m = 0;
      for (let j = i; j < i + 30; j++) m += db[j] ?? -120;
      if (m <= bestDb + 3) { bestDb = Math.min(bestDb, m); best = i; } // ties go to the later spot, for longer pieces
    }
    const cut = (best + 15) / 100;
    pieces.push({ start: +cur.toFixed(3), end: +cut.toFixed(3) });
    cur = cut;
  }
  pieces.push({ start: +cur.toFixed(3), end: +dur.toFixed(3) });
  return pieces.filter((p) => p.end - p.start > 0.05);
}

// 16-bit mono WAV of samples[start..end] seconds.
export function wavBytes(samples, start, end, sr = SR) {
  const a = Math.floor(start * sr), b = Math.min(samples.length, Math.ceil(end * sr)), n = Math.max(0, b - a);
  const buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
  const str = (o, t) => { for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)); };
  str(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); str(8, "WAVE"); str(12, "fmt "); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true); str(36, "data"); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) { const x = Math.max(-1, Math.min(1, samples[a + i])); v.setInt16(44 + i * 2, x < 0 ? x * 0x8000 : x * 0x7fff, true); }
  return new Uint8Array(buf);
}

// Uploads the narration in pieces, waits for Google, and returns {words:[{w,s,e,c}], text, model, costUsd, audioSeconds}.
export async function transcribeRemote(jobId, samples, { durationSec, keyterms, onProgress, onStatus }) {
  const pieces = splitForUpload(samples);
  const { id } = await api("POST", "/api/transcribe/start", { jobId, parts: pieces.length, pieces, durationSec, keyterms });
  for (let n = 0; n < pieces.length; n++) {
    await api("POST", "/api/transcribe/part", { id, n, data: toBase64(wavBytes(samples, pieces[n].start, pieces[n].end)) });
    onProgress?.((n + 1) / pieces.length);
  }
  await api("POST", "/api/transcribe/run", { id });
  emitCall({ type: "start", jobId, stage: "transcribe", audioSeconds: durationSec });
  try { return await waitTranscript(jobId, id, onStatus); } finally { emitCall({ type: "end", jobId, stage: "transcribe" }); }
}
async function waitTranscript(jobId, id, onStatus) {
  const t0 = Date.now();
  while (true) {
    await new Promise((r) => setTimeout(r, 2000));
    const r = await api("GET", `/api/transcribe/result?id=${encodeURIComponent(id)}`);
    onStatus?.(r.status, Math.round((Date.now() - t0) / 1000));
    if (r.status === "done") { for (const f of costListeners) try { f(jobId, r.costUsd || 0); } catch {} return r; }
    if (r.status === "error") throw resultError(r, "Transcription failed");
    if (Date.now() - t0 > 15 * 60 * 1000) throw new Error("Transcription timed out");
  }
}

// Speech chunks from word timings: a new chunk at every pause of 0.6 s or more, at most ~25 s each.
export function chunksFromWords(words, { minPause = 0.6, maxLen = 25 } = {}) {
  const chunks = [];
  let cur = null;
  for (const w of words) {
    const gap = cur ? w.s - cur.words.at(-1).e : Infinity;
    if (!cur || gap >= minPause || (w.e - cur.start > maxLen && /[.,;?!]$/.test(cur.words.at(-1).w)) || w.e - cur.start > maxLen + 8) {
      cur = { id: chunks.length, start: w.s, end: w.e, words: [] };
      chunks.push(cur);
    }
    cur.words.push(w);
    cur.end = w.e;
  }
  return chunks.map((c) => ({ ...c, start: +c.start.toFixed(3), end: +c.end.toFixed(3), text: c.words.map((w) => w.w).join(" ") }));
}

// Key terms (speech adaptation phrases) for Google Speech-to-Text from the title, script, tipsheet and notes.
const STOP = new Set(("about above after again against all also and any are because been before being below between both but " +
  "can could did does doing down during each few for from further had has have having her here hers him his how into its itself " +
  "just more most much must not now off once only other our out over own same she should some such than that their them then " +
  "there these they this those through too under until very was were what when where which while who whom why will with would " +
  "you your yours okay right let's lets going want need look looks thing things first second next last example way ways " +
  "make makes made take takes one two three four five six seven eight nine ten get gets got see says said").split(" "));
const MATH_TERMS = ["recurrence", "recurrence relation", "a sub n", "n minus one", "n minus two", "base case", "initial condition",
  "derivative", "integral", "chain rule", "product rule", "quotient rule", "limit", "summation", "sigma", "theta", "lambda",
  "matrix", "eigenvalue", "eigenvector", "determinant", "vector", "binomial", "factorial", "modulo", "logarithm", "exponent",
  "polynomial", "induction", "big O", "algorithm", "array", "recursion", "Ontario Tech", "nool", "Study Hall"];
export function buildKeyterms(job) {
  const st = job.state || {};
  const text = [job.title, job.eyebrow, job.subtitle, st.script, st.tipsheet, st.notes].filter(Boolean).join("\n")
    .replace(/\\[a-zA-Z]+/g, " ").replace(/[${}_^\\]/g, " ");
  const counts = new Map();
  for (const raw of text.split(/[^A-Za-z'-]+/)) {
    const w = raw.replace(/^'+|'+$/g, "");
    if (w.length < 4 || STOP.has(w.toLowerCase())) continue;
    const k = w.toLowerCase();
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  const fromText = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 120).map(([w]) => w);
  const titleBits = [job.title, job.eyebrow].filter(Boolean);
  return [...new Set([...titleBits, ...MATH_TERMS, ...fromText])].slice(0, 180);
}
