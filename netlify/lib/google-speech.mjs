// Google Cloud Speech-to-Text (API v2, Chirp 3) with a service account key.
// The "key" an admin adds is the service account's JSON key file. We sign a short JWT with it,
// swap it for an access token, and call Recognize on pieces of audio under a minute each.
import crypto from "node:crypto";

const SCOPE = "https://www.googleapis.com/auth/cloud-platform";
const tokens = new Map(); // client_email -> { token, exp }

// Parses and checks a service account JSON key. Throws a plain-English error if it isn't one.
export function parseServiceAccount(text) {
  let sa;
  try { sa = typeof text === "string" ? JSON.parse(text) : text; } catch { throw new Error("That isn't valid JSON. Paste the whole service account key file."); }
  if (!sa || sa.type !== "service_account" || !sa.client_email || !sa.private_key || !sa.project_id) {
    throw new Error("That doesn't look like a Google Cloud service account key (it needs type, project_id, client_email and private_key).");
  }
  return sa;
}

const b64url = (s) => Buffer.from(s).toString("base64url");

// Returns { token } or { status, text } when Google refuses the key.
export async function accessToken(sa, fetcher = globalThis.__SVS_FETCH || fetch) {
  const cached = tokens.get(sa.client_email);
  if (cached && cached.exp > Date.now() + 60_000) return { token: cached.token };
  const now = Math.floor(Date.now() / 1000);
  const tokenUri = sa.token_uri || "https://oauth2.googleapis.com/token";
  const unsigned = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT", ...(sa.private_key_id ? { kid: sa.private_key_id } : {}) }))}.` +
    b64url(JSON.stringify({ iss: sa.client_email, scope: SCOPE, aud: tokenUri, iat: now, exp: now + 3600 }));
  let sig;
  try { sig = crypto.sign("RSA-SHA256", Buffer.from(unsigned), sa.private_key).toString("base64url"); }
  catch { return { status: 400, text: "invalid_grant: the private key in this service account file can't be read" }; }
  const r = await fetcher(tokenUri, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${sig}` }).toString(),
  });
  const text = await r.text();
  if (!r.ok) return { status: r.status, text };
  const d = JSON.parse(text);
  tokens.set(sa.client_email, { token: d.access_token, exp: Date.now() + (Number(d.expires_in) || 3600) * 1000 });
  return { token: d.access_token };
}

export const speechHost = (location) => (!location || location === "global" ? "speech.googleapis.com" : `${location}-speech.googleapis.com`);

// One Recognize call. contentB64 is base64 audio (we send 16 kHz mono WAV under a minute).
export async function recognize({ sa, token, cfg, contentB64, phrases = [], fetcher = globalThis.__SVS_FETCH || fetch }) {
  const loc = cfg.location || "us";
  const url = `https://${speechHost(loc)}/v2/projects/${encodeURIComponent(sa.project_id)}/locations/${loc}/recognizers/_:recognize`;
  const config = {
    autoDecodingConfig: {}, languageCodes: [cfg.language || "en-US"], model: cfg.model || "chirp_3",
    // Chirp 3 rejects enableWordConfidence ("unsupported fields"); it still returns a rough per-word value.
    features: { enableWordTimeOffsets: true, enableAutomaticPunctuation: true },
    ...(phrases.length ? { adaptation: { phraseSets: [{ inlinePhraseSet: { phrases: phrases.map((value) => ({ value, boost: 10 })) } }] } } : {}),
  };
  return fetcher(url, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ config, content: contentB64 }),
  });
}

// "1.500s" -> 1.5
export const secs = (d) => (d == null ? 0 : typeof d === "number" ? d : parseFloat(String(d).replace(/s$/, "")) || 0);

// A Recognize response -> { words:[{w,s,e,c}], text, billedSeconds } with times shifted by `offset` seconds.
export function wordsFrom(resp, offset = 0) {
  const words = [], text = [];
  for (const res of resp.results || []) {
    const alt = res.alternatives?.[0];
    if (!alt) continue;
    if (alt.transcript) text.push(alt.transcript.trim());
    for (const w of alt.words || []) {
      const s = secs(w.startOffset), e = secs(w.endOffset);
      words.push({ w: w.word, s: +(offset + s).toFixed(3), e: +(offset + Math.max(e, s)).toFixed(3), c: w.confidence ?? null });
    }
  }
  return { words, text: text.join(" "), billedSeconds: resp.metadata?.totalBilledDuration != null ? secs(resp.metadata.totalBilledDuration) : null };
}

// A WAV of one second of silence, used to check that a key can really transcribe.
export function silentWavB64(seconds = 1, sr = 16000) {
  const n = Math.round(seconds * sr), b = Buffer.alloc(44 + n * 2);
  b.write("RIFF", 0); b.writeUInt32LE(36 + n * 2, 4); b.write("WAVE", 8); b.write("fmt ", 12);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(sr, 24);
  b.writeUInt32LE(sr * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(n * 2, 40);
  return b.toString("base64");
}

// Model/location pairs to fall back on when Google says the configured one isn't found for a project.
export const FALLBACKS = [["chirp_3", "us"], ["chirp_3", "us-central1"], ["chirp_2", "us-central1"], ["chirp_3", "eu"], ["long", "us"], ["long", "global"]];
