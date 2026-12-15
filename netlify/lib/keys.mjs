// API key health: spots a key that is invalid, expired or missing permissions, flags it for admins,
// and gives the person a clear message (non-admins are asked to contact their manager).
import { getSettings, saveSettings, users, emailKey, nowIso, json, activeKey } from "./lib.mjs";
import { parseServiceAccount, accessToken, recognize, FALLBACKS } from "./google-speech.mjs";
import { SPEECH_SAMPLE_WAV_B64 } from "./speech-sample.mjs";

export const PROVIDER_NAMES = {
  anthropic: "Anthropic (Claude)", gemini: "Google Gemini", googlestt: "Google Cloud Speech-to-Text", elevenlabs: "ElevenLabs",
};

// From a failed response, decide whether the key itself is the problem.
// Returns "invalid", "expired", "permissions" or null (some other failure).
export function keyProblem(provider, status, text) {
  const t = String(text || "");
  const expired = /expire/i.test(t);
  if (provider === "anthropic") {
    if (status === 401) return expired ? "expired" : "invalid";
    if (status === 403 && /api key|disabled|revoked/i.test(t)) return "invalid";
  }
  if (provider === "gemini") {
    if (expired && /key/i.test(t)) return "expired"; // Gemini sends "API key expired" with reason API_KEY_INVALID
    if (/API_KEY_INVALID|API key not valid/i.test(t)) return "invalid";
    if (status === 401) return "invalid";
    if (status === 403 && /API_KEY|api key|leaked|suspended|SERVICE_BLOCKED/i.test(t)) return "invalid";
  }
  if (provider === "googlestt") {
    // Token exchange: the service account key was deleted, disabled or mistyped.
    if (/invalid_grant|invalid_client|account not found|Invalid JWT/i.test(t)) return expired ? "expired" : "invalid";
    if (status === 401) return "invalid";
    // The account can't use Speech-to-Text: missing role, API not enabled, or billing off.
    if (status === 403) return "permissions";
  }
  if (provider === "elevenlabs" && status === 401) return /missing_permissions/i.test(t) ? "permissions" : expired ? "expired" : "invalid";
  return null;
}

export function keyMessage(provider, reason, isAdmin) {
  const what = reason === "expired" ? "has expired"
    : reason === "permissions" ? "is missing a permission it needs"
    : "isn't valid any more (it may have been revoked, or entered incorrectly)";
  const base = `The ${PROVIDER_NAMES[provider] || provider} API key this site uses ${what}, so this step couldn't run. Nothing was charged.`;
  const hint = provider === "googlestt" && reason === "permissions"
    ? " In Google Cloud, check that the Speech-to-Text API is enabled, billing is on, and the service account has the Cloud Speech Client role." : "";
  return isAdmin
    ? `${base}${hint} Add a new key under Admin → API keys, or use Test there once it's fixed.`
    : `${base} Please contact your manager so they can replace the key, then try again.`;
}

export class KeyError extends Error {
  constructor(provider, reason, message) {
    super(message);
    Object.assign(this, { code: "key_invalid", provider, reason });
  }
}

async function isAdmin(email) {
  const u = email && (await users().get(emailKey(email), { type: "json" }));
  return u?.role === "admin";
}

export async function setKeyProblem(keyId, problem) {
  const s = await getSettings();
  const k = s.keys.find((x) => x.id === keyId);
  if (!k) return;
  if (problem) k.problem = problem; else delete k.problem;
  await saveSettings(s);
}

// Call after a failed response. If the key is at fault: flag it and throw a KeyError with the right message.
export async function checkKeyResponse(provider, key, status, text, ownerEmail) {
  const reason = keyProblem(provider, status, text);
  if (!reason) return;
  await setKeyProblem(key.id, { reason, at: nowIso(), detail: String(text || "").slice(0, 300) });
  throw new KeyError(provider, reason, keyMessage(provider, reason, await isAdmin(ownerEmail)));
}

// Before spending: if the active key is already known to be bad, stop with the same message.
export function keyBlockResponse(s, provider, user) {
  const k = activeKey(s, provider);
  if (!k?.problem) return null;
  return json({ error: keyMessage(provider, k.problem.reason, user.role === "admin"), code: "key_invalid", provider }, 503);
}
export function throwIfKeyFlagged(s, provider, user) {
  const k = activeKey(s, provider);
  if (k?.problem) throw new KeyError(provider, k.problem.reason, keyMessage(provider, k.problem.reason, user?.role === "admin"));
}

// Asks the service whether a key works. Returns { ok, reason?, detail?, models? }.
// ok:null means the check itself couldn't run (network etc.), so nothing is decided.
export async function testKey(provider, apiKey) {
  const fetcher = globalThis.__SVS_FETCH || fetch;
  const req = {
    anthropic: ["https://api.anthropic.com/v1/models?limit=100", { "x-api-key": apiKey, "anthropic-version": "2023-06-01" }],
    gemini: ["https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000", { "x-goog-api-key": apiKey }],
    elevenlabs: ["https://api.elevenlabs.io/v1/voices?page_size=1", { "xi-api-key": apiKey }],
  }[provider];
  if (provider === "googlestt") return testGoogleSpeech(apiKey, fetcher);
  if (!req) return { ok: null };
  try {
    const r = await fetcher(req[0], { headers: req[1] });
    const text = await r.text();
    if (r.ok) {
      let models;
      try {
        const d = JSON.parse(text);
        if (provider === "gemini") models = (d.models || []).filter((m) => (m.supportedGenerationMethods || []).includes("generateContent")).map((m) => m.name.replace(/^models\//, ""));
        if (provider === "anthropic") models = (d.data || []).map((m) => m.id);
      } catch {}
      return { ok: true, models };
    }
    // A restricted ElevenLabs key that lacks voices_read is still a working key.
    if (provider === "elevenlabs" && /missing_permissions/i.test(text)) return { ok: true };
    const reason = keyProblem(provider, r.status, text);
    return reason ? { ok: false, reason, detail: text.slice(0, 300) } : { ok: null, detail: `${r.status}: ${text.slice(0, 200)}` };
  } catch (e) {
    return { ok: null, detail: String(e.message || e) };
  }
}

// A service account key works if Google signs it in and it can transcribe one second of silence
// with the chosen model and location (billed as about one second of audio).
async function testGoogleSpeech(json, fetcher) {
  let sa;
  try { sa = parseServiceAccount(json); } catch (e) { return { ok: false, reason: "invalid", detail: e.message }; }
  try {
    const tok = await accessToken(sa, fetcher);
    if (!tok.token) {
      const reason = keyProblem("googlestt", tok.status, tok.text);
      return reason ? { ok: false, reason, detail: String(tok.text).slice(0, 300) } : { ok: null, detail: `${tok.status}: ${String(tok.text).slice(0, 200)}` };
    }
    const cfg = (await getSettings()).googleSpeech;
    const tryOne = async (c) => {
      const r = await recognize({ sa, token: tok.token, cfg: c, contentB64: SPEECH_SAMPLE_WAV_B64, fetcher });
      return { ok: r.ok, status: r.status, text: r.ok ? "" : await r.text() };
    };
    const first = await tryOne(cfg);
    if (first.ok) return { ok: true, models: [cfg.model], detail: `Transcribed a test clip with ${cfg.model} in ${cfg.location}.` };
    const reason = keyProblem("googlestt", first.status, first.text);
    if (reason) return { ok: false, reason, detail: first.text.slice(0, 300) };
    // The key signs in, but this model/location doesn't work for the project. Find combinations that do.
    // (Uses a clip with real speech: Google can answer silence without running the model at all.)
    const tries = FALLBACKS.filter(([m, l]) => !(m === cfg.model && l === cfg.location));
    const results = await Promise.all(tries.map(([model, location]) => tryOne({ ...cfg, model, location }).catch(() => ({ ok: false }))));
    const works = tries.filter((_, i) => results[i].ok).map(([m, l]) => `${m} in ${l}`);
    const why = (() => { try { return JSON.parse(first.text).error.message; } catch { return first.text.slice(0, 200); } })();
    return { ok: null, detail: `Google said "${why}" (${first.status}) for ${cfg.model} in ${cfg.location}. ` +
      (works.length ? `These work for this project: ${works.join("; ")}. Set Settings → Transcription → Model and Location to one of them, save, and press Test again.`
        : "No other model or location worked either, so check in Google Cloud that the Speech-to-Text API is enabled on this project.") };
  } catch (e) {
    return { ok: null, detail: String(e.message || e) };
  }
}
