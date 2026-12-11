// Thin wrapper around the site's API.
export async function api(method, path, body) {
  const r = await fetch(path, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : { "content-type": "application/json" },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    credentials: "same-origin",
  });
  const t = await r.text();
  let data;
  try { data = JSON.parse(t); } catch { data = { error: t || r.statusText }; }
  if (!r.ok) {
    const e = new Error(data.error || `Request failed (${r.status})`);
    e.status = r.status;
    if (data.code) { e.code = data.code; e.provider = data.provider; }
    throw e;
  }
  return data;
}

// An error from a polled background call (keeps its code, e.g. key_invalid, so the page can explain it).
export function resultError(r, fallback) {
  const e = new Error(r.error || fallback);
  if (r.errorCode) { e.code = r.errorCode; e.provider = r.provider; }
  return e;
}

// Which AI the site uses and the model for each stage (set from the server's replies by app.js).
export const ai = { provider: "anthropic", models: {} };
export function setAi(provider, models) {
  if (provider) ai.provider = provider;
  if (models) ai.models = models;
}
// Short, friendly model names: "Opus", "Sonnet", "Haiku" for Claude; "Carbon", "Neon", "Hydrogen" for Gemini.
export function modelName(m) {
  const s = String(m || "");
  const known = [["opus", "Opus"], ["sonnet", "Sonnet"], ["haiku", "Haiku"], ["carbon", "Carbon"], ["neon", "Neon"], ["hydrogen", "Hydrogen"], ["argon", "Argon"]];
  for (const [k, v] of known) if (s.toLowerCase().includes(k)) return v;
  if (/gemini/i.test(s)) return s.replace(/^gemini-?/i, "Gemini ");
  return s || aiName();
}
export const stageName = (stage) => modelName(ai.models[stage]);
export const aiName = () => (ai.provider === "gemini" ? "Gemini" : "Claude");

// Listeners told about each finished call's cost: (jobId, costUsd) => void
export const costListeners = new Set();
// Listeners told when a metered call starts or ends: ({type: "start"|"end", jobId, stage, audioSeconds?}) => void
export const callListeners = new Set();
export const emitCall = (ev) => { for (const f of callListeners) try { f(ev); } catch {} };

// Runs one AI stage (Claude or Gemini, whichever the site uses) through the metered proxy and waits for the reply.
export async function claude(jobId, stage, request, { onStatus, signal } = {}) {
  const { id, model, provider } = await api("POST", "/api/claude/start", { jobId, stage, request });
  if (provider) ai.provider = provider;
  emitCall({ type: "start", jobId, stage, model });
  try { return await waitFor(jobId, id, onStatus && ((st, sec) => onStatus(st, sec, model)), signal); } finally { emitCall({ type: "end", jobId, stage, model }); }
}
async function waitFor(jobId, id, onStatus, signal) {
  const t0 = Date.now();
  let delay = 1000;
  while (true) {
    if (signal?.aborted) throw new Error("Cancelled");
    await new Promise((r) => setTimeout(r, delay));
    delay = Math.min(4000, delay * 1.3);
    const r = await api("GET", `/api/claude/result?id=${encodeURIComponent(id)}`);
    onStatus?.(r.status, Math.round((Date.now() - t0) / 1000));
    if (r.status === "done") { for (const f of costListeners) try { f(jobId, r.costUsd || 0); } catch {} return r; }
    if (r.status === "error") throw resultError(r, `${aiName()} call failed`);
    if (Date.now() - t0 > 16 * 60 * 1000) throw new Error(`${aiName()} call timed out`);
  }
}
