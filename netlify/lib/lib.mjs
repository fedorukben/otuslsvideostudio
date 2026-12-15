// Shared helpers for SLS Video Studio functions.
import { getStore } from "@netlify/blobs";
import crypto from "node:crypto";

// ---------- storage ----------
// Tests can swap in an in-memory store via globalThis.__SVS_STORE_FACTORY.
export function store(name) {
  if (globalThis.__SVS_STORE_FACTORY) return globalThis.__SVS_STORE_FACTORY(name);
  return getStore({ name, consistency: "strong" });
}
export const users = () => store("users");
export const settingsStore = () => store("settings");
export const usageStore = () => store("usage");
export const jobsStore = () => store("jobs");
export const reqStore = () => store("claude-requests");

// ---------- responses ----------
export function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });
}
export const bad = (msg, status = 400) => json({ error: msg }, status);
// Errors that carry a code (e.g. key_invalid) keep it, so the browser can react to them.
export const badErr = (e, status = 500) => json({ error: e.message || "Server error", ...(e.code ? { code: e.code, provider: e.provider } : {}) }, e.code === "key_invalid" ? 503 : status);

export async function body(req) {
  try { return await req.json(); } catch { return {}; }
}

// ---------- secrets ----------
function secret(name) {
  const v = process.env[name];
  if (!v || v.length < 16) throw new Error(`Environment variable ${name} is missing or shorter than 16 characters`);
  return v;
}
export const internalToken = () =>
  crypto.createHash("sha256").update("internal:" + secret("JWT_SECRET")).digest("hex");

// ---------- passwords ----------
export function hashPassword(pw, salt = crypto.randomBytes(16).toString("hex")) {
  const hash = crypto.pbkdf2Sync(pw, salt, 210000, 32, "sha256").toString("hex");
  return { salt, hash };
}
export function checkPassword(pw, user) {
  if (!user?.hash) return false;
  const { hash } = hashPassword(pw, user.salt);
  return crypto.timingSafeEqual(Buffer.from(hash, "hex"), Buffer.from(user.hash, "hex"));
}
export function validPassword(pw) {
  return typeof pw === "string" && pw.length >= 10;
}

// ---------- sessions (HS256 JWT in an HttpOnly cookie) ----------
const b64u = (buf) => Buffer.from(buf).toString("base64url");
export function signToken(payload, ttlSec = 60 * 60 * 12) {
  const head = b64u(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64u(JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + ttlSec }));
  const sig = crypto.createHmac("sha256", secret("JWT_SECRET")).update(`${head}.${body}`).digest("base64url");
  return `${head}.${body}.${sig}`;
}
export function verifyToken(tok) {
  if (!tok) return null;
  const [head, body, sig] = tok.split(".");
  if (!sig) return null;
  const want = crypto.createHmac("sha256", secret("JWT_SECRET")).update(`${head}.${body}`).digest("base64url");
  if (sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return null;
  const p = JSON.parse(Buffer.from(body, "base64url").toString());
  if (p.exp < Date.now() / 1000) return null;
  return p;
}
export const COOKIE = "svs_session";
export function sessionCookie(token, maxAge = 60 * 60 * 12) {
  return `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
}
function readCookie(req, name) {
  const raw = req.headers.get("cookie") || "";
  for (const part of raw.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
}
export const emailKey = (e) => String(e || "").trim().toLowerCase();

// Returns the signed-in user record (fresh from storage) or null.
export async function currentUser(req) {
  const p = verifyToken(readCookie(req, COOKIE));
  if (!p) return null;
  const u = await users().get(emailKey(p.sub), { type: "json" });
  if (!u || u.active === false) return null;
  if ((u.sessionVersion || 0) !== (p.sv || 0)) return null; // password reset / sign-out-everywhere
  return u;
}
export async function requireUser(req, role) {
  const u = await currentUser(req);
  if (!u) return { error: bad("Not signed in", 401) };
  if (role === "admin" && u.role !== "admin") return { error: bad("Admins only", 403) };
  // Light CSRF guard: state-changing requests must be JSON (forms can't send that cross-site).
  if (req.method !== "GET" && !(req.headers.get("content-type") || "").includes("application/json")) {
    return { error: bad("Expected JSON", 415) };
  }
  return { user: u };
}
export const publicUser = (u) => ({
  email: u.email, name: u.name, role: u.role, active: u.active !== false,
  monthlyLimitUsd: u.monthlyLimitUsd ?? null, monthlyVideoLimit: u.monthlyVideoLimit ?? null,
  createdAt: u.createdAt, lastLoginAt: u.lastLoginAt || null,
});

// ---------- API key encryption (AES-256-GCM) ----------
const encKey = () => crypto.createHash("sha256").update(secret("ENCRYPTION_SECRET")).digest();
export function encrypt(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", encKey(), iv);
  const enc = Buffer.concat([c.update(text, "utf8"), c.final()]);
  return [iv, c.getAuthTag(), enc].map((b) => b.toString("base64")).join(".");
}
export function decrypt(blob) {
  const [iv, tag, enc] = blob.split(".").map((s) => Buffer.from(s, "base64"));
  const d = crypto.createDecipheriv("aes-256-gcm", encKey(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(enc), d.final()]).toString("utf8");
}

// ---------- settings ----------
// Prices are USD per million tokens. Admins can edit them in Settings.
export const DEFAULT_SETTINGS = {
  monthlyCapUsd: 50,
  defaultUserMonthlyLimitUsd: null,
  defaultUserMonthlyVideoLimit: null,
  asrModel: "Xenova/whisper-small.en",
  // Transcription: "browser" (free Whisper on the user's computer) or "google" (Google Cloud Speech-to-Text, metered, word-level timing)
  asrProvider: "browser",
  // Google Cloud Speech-to-Text v2. chirp_3 needs a regional endpoint: "us", "eu", or a region such as
  // "northamerica-northeast1" (Montréal) where Chirp 3 is offered.
  googleSpeech: { model: "chirp_3", location: "us", language: "en-US" },
  showCost: true, // show $ on video pages, including a live total while a video is being made
  // Admin approval before a video can spend anything: "none", "threshold" (estimate over approvalThresholdUsd) or "always".
  allowAdvanced: true, // advanced scenes (Claude-written animation code) may be used
  approvalMode: "none",
  approvalThresholdUsd: 1,
  // Which AI does the text stages: "anthropic" (Claude) or "gemini" (Google Gemini). Admins switch it in Settings.
  aiProvider: "anthropic",
  // A quick AI estimate of each new video's total cost (Haiku or Hydrogen), used for approvals; the formula is the fallback.
  aiEstimate: true,
  geminiStageModels: {
    "estimate": "gemini-4-hydrogen",
    "math-pass": "gemini-4-hydrogen",
    "plan": "gemini-4-carbon",
    "fix": "gemini-4-neon",
    "revise": "gemini-4-neon",
    "frame-check": "gemini-4-hydrogen",
  },
  stageModels: {
    "estimate": "claude-haiku-5-5",
    "math-pass": "claude-haiku-5-5",
    "plan": "claude-opus-5-5",
    "fix": "claude-sonnet-5-5",
    "revise": "claude-sonnet-5-5",
    "frame-check": "claude-haiku-5-5",
  },
  prices: {
    "claude-opus-5-5": { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 },
    "claude-sonnet-5-5": { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 },
    "claude-haiku-5-5": {
      input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01,
      longPromptOver: 100000,
      long: { input: 0.5, output: 2.5, cacheWrite: 0.625, cacheRead: 0.05 },
    },
    // Gemini 4 (December 2026 list prices; output includes thinking tokens). Cache reads assumed at 10% of input.
    "gemini-4-carbon": { input: 4, output: 20, cacheRead: 0.4 },
    "gemini-4-neon": { input: 3, output: 15, cacheRead: 0.3 },
    "gemini-4-hydrogen": { input: 1.5, output: 7.5, cacheRead: 0.15 },
  },
  // Google Speech-to-Text, USD per minute of audio by model (billed by the second; first 60 minutes a month are free,
  // which isn't counted here). Key terms (speech adaptation) cost nothing extra.
  speechPrices: { chirp_3: 0.016, chirp_2: 0.016, chirp: 0.016, latest_long: 0.016 },
  // Voice patching: each person can clone their own voice (ElevenLabs Instant Voice Clone) to re-say a line.
  allowVoice: true,
  elevenlabsModel: "eleven_multilingual_v2",
  voicePrices: { // USD per 1,000 characters of generated speech, by ElevenLabs model
    "eleven_multilingual_v2": 0.10, "eleven_v3": 0.10, "eleven_flash_v2_5": 0.05, "eleven_turbo_v2_5": 0.05,
  },
  keys: [], // [{id, provider: "anthropic"|"gemini"|"googlestt"|"elevenlabs", label, last4, enc, active, addedAt, addedBy}]
};
export async function getSettings() {
  const s = (await settingsStore().get("config", { type: "json" })) || {};
  const { transcriptionPrices, assemblyaiModels, ...rest } = s; // AssemblyAI settings, no longer used
  return {
    ...DEFAULT_SETTINGS, ...rest,
    // AssemblyAI was replaced by Google Cloud Speech-to-Text (Dec 2026); a site set to AssemblyAI moves to Google.
    asrProvider: s.asrProvider === "google" || s.asrProvider === "assemblyai" ? "google" : "browser",
    googleSpeech: { ...DEFAULT_SETTINGS.googleSpeech, ...(s.googleSpeech || {}) },
    speechPrices: { ...DEFAULT_SETTINGS.speechPrices, ...(s.speechPrices || {}) },
    stageModels: { ...DEFAULT_SETTINGS.stageModels, ...(s.stageModels || {}) },
    geminiStageModels: { ...DEFAULT_SETTINGS.geminiStageModels, ...(s.geminiStageModels || {}) },
    prices: { ...DEFAULT_SETTINGS.prices, ...(s.prices || {}) },
    voicePrices: { ...DEFAULT_SETTINGS.voicePrices, ...(s.voicePrices || {}) },
    keys: (s.keys || []).map((k) => ({ provider: "anthropic", ...k })),
  };
}
export const saveSettings = (s) => settingsStore().setJSON("config", s);
export const PROVIDERS = ["anthropic", "gemini", "googlestt", "elevenlabs"];
// The AI used for the text stages, and the model for one stage.
export const aiProviderOf = (s) => (s.aiProvider === "gemini" ? "gemini" : "anthropic");
export const stageModelOf = (s, stage) => (aiProviderOf(s) === "gemini" ? s.geminiStageModels : s.stageModels)[stage];
export const activeKey = (s, provider = "anthropic") => s.keys.find((k) => (k.provider || "anthropic") === provider && k.active);

export function costOf(prices, model, u) {
  let p = prices[model];
  if (!p) return null;
  const promptTokens = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
  if (p.longPromptOver && p.long && promptTokens > p.longPromptOver) p = { ...p, ...p.long };
  return (
    (u.input_tokens || 0) * p.input +
    (u.output_tokens || 0) * p.output +
    (u.cache_creation_input_tokens || 0) * (p.cacheWrite ?? p.input * 1.25) +
    (u.cache_read_input_tokens || 0) * (p.cacheRead ?? p.input * 0.1)
  ) / 1e6;
}

// ---------- usage ----------
export const monthOf = (d = new Date()) => d.toISOString().slice(0, 7);
export async function usageForMonth(month) {
  const st = usageStore();
  const { blobs } = await st.list({ prefix: `${month}/` });
  const rows = await Promise.all(blobs.map((b) => st.get(b.key, { type: "json" })));
  return rows.filter(Boolean).sort((a, b) => a.ts.localeCompare(b.ts));
}
export async function jobsForMonth(month) {
  const st = jobsStore();
  const { blobs } = await st.list();
  const rows = await Promise.all(blobs.map((b) => st.get(b.key, { type: "json" })));
  return rows.filter((j) => j && (j.createdAt || "").startsWith(month));
}

// Throws a Response if a new spend would break a cap.
export async function checkSpend(user) {
  const s = await getSettings();
  const rows = await usageForMonth(monthOf());
  const total = rows.reduce((a, r) => a + (r.costUsd || 0), 0);
  if (s.monthlyCapUsd != null && total >= s.monthlyCapUsd) {
    return `This month's spending cap ($${Number(s.monthlyCapUsd).toFixed(2)}) has been reached. Ask an admin to raise it.`;
  }
  const lim = user.monthlyLimitUsd ?? s.defaultUserMonthlyLimitUsd;
  if (lim != null) {
    const mine = rows.filter((r) => r.user === user.email).reduce((a, r) => a + (r.costUsd || 0), 0);
    if (mine >= lim) return `You've reached your monthly limit of $${Number(lim).toFixed(2)}. Ask an admin to raise it.`;
  }
  return null;
}

export const newId = () => crypto.randomBytes(9).toString("base64url");

// Rough cost of one video before it's made: slide planning (Opus) dominates; longer narration
// means bigger prompts and more slides. Transcription is added if Google Speech-to-Text is chosen.
export const DEFAULT_COST_MODEL = { base: 0.46, perMin: 0.039, n: 0, source: "default" };

// Learns cost = base + perMin × minutes from finished videos (Claude cost only; transcription is added separately
// because its price is known exactly). With few videos it leans on the default; with more, on the data.
export async function costModel() {
  const st = jobsStore();
  const { blobs } = await st.list();
  const jobs = (await Promise.all(blobs.map((b) => st.get(b.key, { type: "json" }))))
    .filter((j) => j && j.status === "done" && j.durationSec > 0 && (j.costUsd || 0) > 0);
  if (!jobs.length) return { ...DEFAULT_COST_MODEL, points: [] };
  // transcription spend per job (from usage logs) so it can be taken out
  const months = new Set(jobs.map((j) => (j.createdAt || "").slice(0, 7)));
  const trans = {};
  for (const m of months) for (const r of await usageForMonth(m)) if (r.stage === "transcribe") trans[r.jobId] = (trans[r.jobId] || 0) + (r.costUsd || 0);
  const pts = jobs.map((j) => ({ id: j.id, title: j.title, owner: j.owner, min: j.durationSec / 60, claude: (j.costUsd || 0) - (trans[j.id] || 0),
    total: j.costUsd || 0, estimate: j.approval?.estimateUsd ?? null, finishedAt: j.updatedAt }))
    .filter((p) => p.claude > 0);
  const n = pts.length;
  if (!n) return { ...DEFAULT_COST_MODEL, points: [] };
  const mx = pts.reduce((a, p) => a + p.min, 0) / n, my = pts.reduce((a, p) => a + p.claude, 0) / n;
  const sxx = pts.reduce((a, p) => a + (p.min - mx) ** 2, 0), sxy = pts.reduce((a, p) => a + (p.min - mx) * (p.claude - my), 0);
  // Lengths too similar to tell a slope from noise: keep the default slope, fit only the base.
  let perMin = n >= 3 && sxx >= 4 ? Math.max(0, sxy / sxx) : DEFAULT_COST_MODEL.perMin;
  let base = Math.max(0.05, my - perMin * mx);
  const w = n / (n + 5); // trust the data more as it grows
  return {
    base: +(w * base + (1 - w) * DEFAULT_COST_MODEL.base).toFixed(4),
    perMin: +(w * perMin + (1 - w) * DEFAULT_COST_MODEL.perMin).toFixed(4),
    n, source: "learned", weight: +w.toFixed(2), points: pts,
  };
}

export function estimateVideoCost(s, durationSec, model = DEFAULT_COST_MODEL) {
  const min = Math.max(0.5, (Number(durationSec) || 300) / 60);
  let usd = model.base + model.perMin * min;  // Claude: planning, fixes, review rounds, math pass, frame check
  if (s.asrProvider === "google") {
    const sp = s.speechPrices || {};
    usd += min * (sp[s.googleSpeech?.model || "chirp_3"] ?? sp.chirp_3 ?? 0.016);
  }
  return Math.ceil(usd * 100) / 100;
}

// Blocks spending on a video that is waiting for approval, was declined, or used its approved budget.
export function approvalBlock(job) {
  const a = job.approval;
  if (!a?.required) return null;
  if (a.status === "pending") return "This video is waiting for an admin to approve it.";
  if (a.status === "declined") return `An admin declined this video${a.note ? `: ${a.note}` : "."}`;
  if (a.limitUsd != null && (job.costUsd || 0) >= a.limitUsd) {
    return `This video has used its approved budget of $${Number(a.limitUsd).toFixed(2)}. Ask an admin to raise it.`;
  }
  return null;
}
export const nowIso = () => new Date().toISOString();
