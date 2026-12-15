// Sends one recording to Google Cloud Speech-to-Text, records usage + cost, then deletes the
// uploaded parts from Netlify Blobs. The browser splits the narration at quiet points into pieces
// under a minute (Recognize's limit) and uploads each as 16 kHz mono WAV, so part n is piece n.
// Google doesn't keep audio sent to Recognize (unless the project opts in to data logging).
import {
  store, reqStore, jobsStore, usageStore, getSettings, decrypt, nowIso, monthOf, newId, activeKey,
} from "./lib.mjs";
import { checkKeyResponse } from "./keys.mjs";
import { parseServiceAccount, accessToken, recognize, wordsFrom, FALLBACKS } from "./google-speech.mjs";

export const partsStore = () => store("audio-parts");
const CONCURRENT = 3;

export async function runTranscription(id) {
  const rs = reqStore();
  const r = await rs.get(id, { type: "json" });
  if (!r || r.status !== "queued") return;
  Object.assign(r, { status: "running", startedAt: nowIso() });
  await rs.setJSON(id, r);
  const fetcher = globalThis.__SVS_FETCH || fetch;
  const wait = (ms) => new Promise((res) => setTimeout(res, globalThis.__SVS_FETCH ? 5 : ms));
  try {
    const s = await getSettings();
    const key = activeKey(s, "googlestt");
    if (!key) throw new Error("No active Google Cloud Speech-to-Text key");
    const sa = parseServiceAccount(decrypt(key.enc));
    let cfg = s.googleSpeech;
    let fallback = null; // set if Google can't find the configured model/location and another one works

    const tok = await accessToken(sa, fetcher);
    if (!tok.token) {
      await checkKeyResponse("googlestt", key, tok.status, tok.text, r.owner);
      throw new Error(`Google sign-in failed (${tok.status}): ${String(tok.text).slice(0, 300)}`);
    }

    const pieces = r.pieces?.length === r.parts ? r.pieces : Array.from({ length: r.parts }, (_, n) => ({ start: n * 55, end: (n + 1) * 55 }));
    let phrases = (r.keyterms || []).slice(0, 500); // Chirp 3 allows up to 1,000 phrases per request
    const out = new Array(pieces.length);

    const one = async (n) => {
      const b64 = await partsStore().get(`${id}/${n}`);
      if (!b64) throw new Error(`Audio part ${n + 1} of ${r.parts} is missing; upload it again`);
      for (let attempt = 0; ; attempt++) {
        const resp = await recognize({ sa, token: tok.token, cfg, contentB64: b64, phrases, fetcher });
        if (resp.ok) { out[n] = wordsFrom(await resp.json(), pieces[n].start); return; }
        const t = await resp.text();
        await checkKeyResponse("googlestt", key, resp.status, t, r.owner);
        // If the model or region won't take key terms (400, or 404 from some regions), carry on without them.
        if (phrases.length && ((resp.status === 400 && /adaptation|phrase/i.test(t)) || resp.status === 404)) { phrases = []; continue; }
        if (resp.status === 404 && !fallback) {
          fallback = (async () => {
            for (const [model, location] of FALLBACKS) {
              if (model === s.googleSpeech.model && location === s.googleSpeech.location) continue;
              const c = { ...s.googleSpeech, model, location };
              const t = await recognize({ sa, token: tok.token, cfg: c, contentB64: b64, phrases: [], fetcher });
              if (t.ok) return c;
            }
            return null;
          })();
        }
        if (resp.status === 404) {
          const c = await fallback;
          if (c) { cfg = c; continue; }
        }
        if (resp.status === 404) throw new Error(`Google Speech-to-Text answered "not found" for ${s.googleSpeech.model} in ${s.googleSpeech.location}, and for every other model and location tried, ` +
          `on project ${sa.project_id}. Check in Google Cloud that the Speech-to-Text API is enabled on that project, or switch transcription to Whisper in Settings.`);
        if ((resp.status === 429 || resp.status >= 500) && attempt < 3) { await wait(2000 * (attempt + 1)); continue; }
        if (resp.status === 400) throw new Error(`Google Speech-to-Text rejected the request: ${t.slice(0, 300)}`);
        throw new Error(`Google Speech-to-Text failed (${resp.status}): ${t.slice(0, 300)}`);
      }
    };
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(CONCURRENT, pieces.length) }, async () => {
      while (next < pieces.length) await one(next++);
    }));

    const words = out.flatMap((o) => o.words).sort((a, b) => a.s - b.s);
    const text = out.map((o) => o.text).filter(Boolean).join(" ");
    // Google bills each request by the second.
    const billed = out.reduce((a, o, n) => a + (o.billedSeconds ?? Math.ceil(pieces[n].end - pieces[n].start)), 0);
    const seconds = pieces.reduce((a, p) => a + (p.end - p.start), 0) || r.durationSec || 0;
    const model = cfg.model || "chirp_3";
    const perMin = s.speechPrices[model] ?? s.speechPrices.chirp_3 ?? 0.016;
    const cost = (billed / 60) * perMin;
    const ts = nowIso();
    await usageStore().setJSON(`${monthOf()}/${ts}-${newId()}`, {
      ts, user: r.owner, jobId: r.jobId, jobTitle: r.jobTitle, stage: "transcribe", model: `google/${model}`, location: cfg.location,
      input: 0, output: 0, cacheWrite: 0, cacheRead: 0, audioSeconds: Math.round(seconds), keyterms: phrases.length,
      costUsd: cost, priced: true,
    });
    const js = jobsStore();
    const job = await js.get(r.jobId, { type: "json" });
    if (job) { job.costUsd = (job.costUsd || 0) + cost; job.calls = (job.calls || 0) + 1; await js.setJSON(job.id, job); }

    Object.assign(r, { status: "done", words, text, model, location: cfg.location,
      ...(cfg !== s.googleSpeech ? { note: `Used ${cfg.model} in ${cfg.location}, because Google couldn't find ${s.googleSpeech.model} in ${s.googleSpeech.location} for this project.` } : {}), audioSeconds: seconds, costUsd: cost, finishedAt: nowIso() });
    await rs.setJSON(id, r);
  } catch (e) {
    console.error(e);
    Object.assign(r, { status: "error", error: String(e.message || e), finishedAt: nowIso(), ...(e.code ? { errorCode: e.code, provider: e.provider } : {}) });
    await rs.setJSON(id, r);
  } finally {
    // Privacy: remove the audio parts here.
    for (let n = 0; n < (r.parts || 0); n++) { try { await partsStore().delete(`${id}/${n}`); } catch {} }
  }
}
