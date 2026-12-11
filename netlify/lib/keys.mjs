// API key health: spots a key that is invalid, expired or missing permissions, flags it for admins,
// and gives the person a clear message (non-admins are asked to contact their manager).
import { getSettings, saveSettings, users, emailKey, nowIso, json, activeKey } from "./lib.mjs";

export const PROVIDER_NAMES = {
  anthropic: "Anthropic (Claude)", gemini: "Google Gemini", assemblyai: "AssemblyAI", elevenlabs: "ElevenLabs",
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
  if (provider === "assemblyai" && status === 401) return expired ? "expired" : "invalid";
  if (provider === "elevenlabs" && status === 401) return /missing_permissions/i.test(t) ? "permissions" : expired ? "expired" : "invalid";
  return null;
}

export function keyMessage(provider, reason, isAdmin) {
  const what = reason === "expired" ? "has expired"
    : reason === "permissions" ? "is missing a permission it needs"
    : "isn't valid any more (it may have been revoked, or entered incorrectly)";
  const base = `The ${PROVIDER_NAMES[provider] || provider} API key this site uses ${what}, so this step couldn't run. Nothing was charged.`;
  return isAdmin
    ? `${base} Add a new key under Admin → API keys, or use Test there once it's fixed.`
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
    assemblyai: ["https://api.assemblyai.com/v2/transcript?limit=1", { authorization: apiKey }],
    elevenlabs: ["https://api.elevenlabs.io/v1/voices?page_size=1", { "xi-api-key": apiKey }],
  }[provider];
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
