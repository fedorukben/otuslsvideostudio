// AI cost estimate for a new video. A cheap model (Haiku or Hydrogen, Settings → "Cost estimate" stage)
// reads the script, tipsheet and notes, the narration length, today's prices, and what recent finished
// videos actually cost, then predicts the total. If it fails or is slow, the formula estimate is used.
import {
  jobsStore, usageStore, usageForMonth, decrypt, costOf, nowIso, monthOf, newId, activeKey, aiProviderOf, stageModelOf,
} from "./lib.mjs";
import { callAI } from "./claude-run.mjs";

const TIME_LIMIT_MS = 8000; // the page waits for this when a video is created

const words = (t) => (String(t || "").match(/\S+/g) || []).length;
const clip = (t, n) => { t = String(t || ""); return t.length > n ? `${t.slice(0, n)}\n[… ${t.length - n} more characters]` : t; };

// What recent finished videos cost, split by stage, so the model can calibrate against real numbers.
export async function recentVideos(n = 12) {
  const st = jobsStore();
  const { blobs } = await st.list();
  const jobs = (await Promise.all(blobs.map((b) => st.get(b.key, { type: "json" }))))
    .filter((j) => j && j.status === "done" && (j.costUsd || 0) > 0)
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))).slice(0, n);
  const byJob = {};
  for (const m of new Set(jobs.map((j) => (j.createdAt || "").slice(0, 7)))) {
    for (const r of await usageForMonth(m)) {
      if (!r.jobId) continue;
      const k = (byJob[r.jobId] ||= {});
      k[r.stage] = +((k[r.stage] || 0) + (r.costUsd || 0)).toFixed(4);
    }
  }
  return jobs.map((j) => ({
    title: j.title, minutes: +((j.durationSec || 0) / 60).toFixed(1), scriptWords: words(j.state?.script),
    tipsheetWords: words(j.state?.tipsheet), notesWords: words(j.state?.notes), advanced: j.state?.advancedMode || "off",
    slides: j.state?.spec?.scenes?.length ?? null, totalUsd: +(j.costUsd || 0).toFixed(4), byStage: byJob[j.id] || {},
  }));
}

function prompt(s, job, history, formulaUsd) {
  const stages = ["math-pass", "plan", "fix", "revise", "frame-check"];
  const priceOf = (m) => s.prices[m] ? `${m} ($${s.prices[m].input}/M in, $${s.prices[m].output}/M out)` : m;
  const system = `[stage:estimate] You estimate what one short explainer video will cost to make in the SLS Video Studio, in US dollars.
The pipeline, per video:
1. Transcription: ${s.asrProvider === "google" ? `Chirp (Google), $${s.speechPrices[s.googleSpeech.model] ?? 0.016} per minute of audio` : "in-browser Whisper, free"}.
2. Math pass (${priceOf(stageModelOf(s, "math-pass"))}): turns spoken math into LaTeX in batches. Small.
3. Slide planning (${priceOf(stageModelOf(s, "plan"))}): reads the transcript, script, tipsheet and notes and writes every slide. Usually the biggest cost; grows with length and with how many diagrams, equations and code panels the topic needs.
4. Automatic fixes (${priceOf(stageModelOf(s, "fix"))}): repairs slide specs that fail checks; more likely with complex diagrams.
5. Review comments (${priceOf(stageModelOf(s, "revise"))}): one call per round of comments the person makes; often 0–2 rounds.
6. Frame check (${priceOf(stageModelOf(s, "frame-check"))}): looks at rendered frames as images.
Advanced scenes (custom animation code) add planning and fix work when they are on ("auto" lets the planner decide, "requested" means the person asked for some).
A simple formula (base + per minute, fitted to past videos) gives $${formulaUsd.toFixed(2)} for this one; use it as a starting point, not the answer.
Reply with JSON only, no prose: {"estimateUsd": number, "lowUsd": number, "highUsd": number, "reasons": ["short reason", ...]} with at most 3 reasons of under 15 words each, written for the person making the video.`;
  const user = `Recent finished videos and what they actually cost (newest first; byStage is USD per stage):
${history.length ? JSON.stringify(history) : "(none yet — rely on the pipeline description and the formula)"}

The new video:
${JSON.stringify({ title: job.title, subject: job.stream, minutesOfNarration: +((job.durationSec || 0) / 60).toFixed(1),
    advancedScenes: job.state.advancedMode, advancedNotes: job.state.advancedNotes || undefined,
    scriptWords: words(job.state.script), tipsheetWords: words(job.state.tipsheet), notesWords: words(job.state.notes) })}

<script>
${clip(job.state.script, 9000)}
</script>
<tipsheet>
${clip(job.state.tipsheet, 5000)}
</tipsheet>
<notes>
${clip(job.state.notes, 1500)}
</notes>`;
  return { system, messages: [{ role: "user", content: user }], max_tokens: 400, temperature: 0 };
}

function parse(text) {
  const m = String(text).match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const d = JSON.parse(m[0]);
    const n = (v) => (typeof v === "number" && isFinite(v) && v > 0 ? v : null);
    if (!n(d.estimateUsd)) return null;
    return { estimateUsd: d.estimateUsd, lowUsd: n(d.lowUsd), highUsd: n(d.highUsd),
      reasons: (Array.isArray(d.reasons) ? d.reasons : []).map((r) => String(r).slice(0, 140)).slice(0, 3) };
  } catch { return null; }
}

// Returns the AI estimate (already charged to the job and the usage log) or null to fall back on the formula.
export async function aiEstimate(s, user, job, formulaUsd) {
  if (s.aiEstimate === false) return null;
  const provider = aiProviderOf(s);
  const key = activeKey(s, provider);
  const model = stageModelOf(s, "estimate");
  if (!key || key.problem || !model) return null;
  const fetcher = globalThis.__SVS_FETCH || fetch;
  try {
    const history = await recentVideos();
    const r = { owner: user.email, model, request: prompt(s, job, history, formulaUsd) };
    const call = provider === "gemini" ? callAI("gemini", r, key, fetcher) : callAI("anthropic", r, key, fetcher);
    const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error("estimate timed out")), TIME_LIMIT_MS));
    const { text, usage } = await Promise.race([call, timeout]);
    const cost = costOf(s.prices, model, usage) ?? 0;
    const ts = nowIso();
    await usageStore().setJSON(`${monthOf()}/${ts}-${newId()}`, {
      ts, user: user.email, jobId: job.id, jobTitle: job.title, stage: "estimate", model, provider,
      input: usage.input_tokens || 0, output: usage.output_tokens || 0,
      cacheWrite: usage.cache_creation_input_tokens || 0, cacheRead: usage.cache_read_input_tokens || 0,
      costUsd: cost, priced: !!s.prices[model],
    });
    job.costUsd = (job.costUsd || 0) + cost;
    job.calls = (job.calls || 0) + 1;
    const got = parse(text);
    if (!got) return null;
    // Keep it within reason of the fitted formula, in case the model misreads the task.
    const clamp = (v) => Math.min(formulaUsd * 4, Math.max(formulaUsd / 3, v));
    const est = Math.ceil(clamp(got.estimateUsd) * 100) / 100;
    const low = got.lowUsd ? Math.min(est, Math.floor(clamp(got.lowUsd) * 100) / 100) : null;
    const high = got.highUsd ? Math.max(est, Math.ceil(clamp(got.highUsd) * 100) / 100) : null;
    return { estimateUsd: est, lowUsd: low, highUsd: high, reasons: got.reasons, model, costUsd: cost, basedOn: history.length };
  } catch (e) {
    console.error("AI estimate failed; using the formula", e);
    return null;
  }
}
