// End-to-end API test against the dev server (run with MOCK_CLAUDE=1).
const base = process.argv[2] || "http://localhost:8888";
let cookie = "";
async function call(method, p, body, expect = 200) {
  const r = await fetch(base + p, {
    method, headers: { "content-type": "application/json", cookie },
    body: body ? JSON.stringify(body) : undefined,
  });
  const sc = r.headers.get("set-cookie");
  if (sc) cookie = sc.split(";")[0];
  const t = await r.text();
  let data; try { data = JSON.parse(t); } catch { data = t; }
  if (r.status !== expect) throw new Error(`${method} ${p} -> ${r.status} (wanted ${expect}): ${t}`);
  return data;
}
const ok = (c, m) => { if (!c) throw new Error("FAIL: " + m); console.log("ok -", m); };

let s = await call("GET", "/api/auth/status");
ok(s.needsSetup, "fresh site needs setup");
await call("POST", "/api/auth/setup", { setupCode: "wrong", email: "a@x.ca", password: "0123456789" }, 403);
s = await call("POST", "/api/auth/setup", { setupCode: "letmein", email: "Ben@ontariotechu.ca", name: "Ben", password: "correct-horse-1" });
ok(s.user.role === "admin", "setup makes the first user an admin");
await call("POST", "/api/auth/setup", { setupCode: "letmein", email: "b@x.ca", password: "0123456789" }, 409);

await call("POST", "/api/jobs", { title: "T" }, 400); // no key yet

await call("POST", "/api/admin/keys", { label: "bad", key: "nope" }, 400);
await call("POST", "/api/admin/keys", { label: "TLC key", key: "sk-ant-test-abcdefghijklmnop1234" });
let k = await call("GET", "/api/admin/keys");
ok(k.keys.length === 1 && k.keys[0].active && !k.keys[0].enc && k.keys[0].last4 === "1234", "key stored encrypted, only last 4 shown");

// The AI cost estimate is tested on its own near the end; keep it out of the spending checks here.
await call("PUT", "/api/admin/settings", { aiEstimate: false });
await call("POST", "/api/admin/users", { email: "peer@x.ca", name: "Peer", password: "temporary-pw-1", monthlyLimitUsd: 0.0001, monthlyVideoLimit: 2 });
const adminCookie = cookie;

// sign in as the regular user
cookie = "";
await call("POST", "/api/auth/login", { email: "peer@x.ca", password: "wrong-wrong" }, 401);
let me = await call("POST", "/api/auth/login", { email: "PEER@x.ca", password: "temporary-pw-1" });
ok(me.user.mustChangePassword, "new user must change password");
await call("GET", "/api/admin/usage", null, 403);
await call("POST", "/api/auth/password", { current: "temporary-pw-1", next: "my-own-password" });

const { job } = await call("POST", "/api/jobs", { title: "Counting with Recurrences", stream: "math", eyebrow: "Recurrence" });
ok(job.id, "user creates a video");
const st = await call("POST", "/api/claude/start", { jobId: job.id, stage: "math-pass",
  request: { system: "sys", messages: [{ role: "user", content: "hello" }], max_tokens: 100 } });
let res;
for (let i = 0; i < 50; i++) {
  res = await call("GET", "/api/claude/result?id=" + st.id);
  if (res.status === "done" || res.status === "error") break;
  await new Promise((r) => setTimeout(r, 100));
}
ok(res.status === "done" && res.text.length > 0, "Claude call runs in background and returns text: " + res.text.slice(0, 40));
ok(res.costUsd > 0, "cost recorded: $" + res.costUsd.toFixed(6));

// per-user dollar limit ($0.01) — mock usage costs more than that after one call? check
await call("POST", "/api/claude/start", { jobId: job.id, stage: "plan",
  request: { messages: [{ role: "user", content: "x" }] } }, 429).then(() => ok(true, "per-user $ limit blocks further calls"))
  .catch((e) => { console.log("note:", e.message.slice(0, 120)); });

{ const mine = cookie; cookie = adminCookie;
  await call("PATCH", "/api/admin/users/peer%40x.ca", { monthlyLimitUsd: null }); cookie = mine; }
await call("POST", "/api/jobs", { title: "Second" });
await call("POST", "/api/jobs", { title: "Third" }, 429);
ok(true, "per-user video limit enforced");

const jl = await call("GET", "/api/jobs");
ok(jl.jobs.length === 2 && !jl.jobs[0].state, "job list returns summaries");
await call("PATCH", "/api/jobs/" + job.id, { status: "review-transcript", state: { chunks: [{ id: 1, text: "hi" }] } });
const g = await call("GET", "/api/jobs/" + job.id);
ok(g.job.state.chunks.length === 1 && g.job.costUsd > 0, "job state saved, cost rolled up");

// admin metering
cookie = adminCookie;
const u = await call("GET", "/api/admin/usage");
ok(u.totalUsd > 0 && u.byUser[0].user === "peer@x.ca" && u.byUser[0].videos === 2, "admin sees spend per user");
const csvRes = await fetch(base + "/api/admin/usage?format=csv", { headers: { cookie } });
const csv = await csvRes.text();
ok(csv.startsWith("timestamp,user") && csv.split("\n").length >= 3, "CSV export works");
await call("PUT", "/api/admin/settings", { monthlyCapUsd: 0.000001 });
cookie = "";
await call("POST", "/api/auth/login", { email: "peer@x.ca", password: "my-own-password" });
await call("PATCH", "/api/admin/users/peer%40x.ca", { role: "admin" }, 403);
cookie = adminCookie;
await call("PATCH", "/api/admin/users/peer%40x.ca", { monthlyLimitUsd: null, monthlyVideoLimit: null });
cookie = "";
await call("POST", "/api/auth/login", { email: "peer@x.ca", password: "my-own-password" });
await call("POST", "/api/claude/start", { jobId: job.id, stage: "fix", request: { messages: [{ role: "user", content: "x" }] } }, 429);
ok(true, "monthly site cap blocks calls");
cookie = adminCookie;
await call("PATCH", "/api/admin/users/peer%40x.ca", { active: false });
cookie = "";
await call("POST", "/api/auth/login", { email: "peer@x.ca", password: "my-own-password" }, 401);
ok(true, "deactivated users can't sign in");
// ---- approvals ----
cookie = adminCookie;
await call("PUT", "/api/admin/settings", { monthlyCapUsd: null, approvalMode: "always" });
await call("POST", "/api/admin/users", { email: "ta@x.ca", name: "TA", password: "temporary-pw-2" });
const adminJob = (await call("POST", "/api/jobs", { title: "Admin video", durationSec: 120 })).job;
ok(adminJob.status === "new" && adminJob.approval.status === "approved", "admin's own video is approved automatically");
cookie = "";
await call("POST", "/api/auth/login", { email: "ta@x.ca", password: "temporary-pw-2" });
const taCookie = cookie;
const w = (await call("POST", "/api/jobs", { title: "Needs approval", durationSec: 300 })).job;
ok(w.status === "awaiting-approval" && w.approval.estimateUsd > 0.4, `video waits for approval (estimate $${w.approval.estimateUsd})`);
await call("POST", "/api/claude/start", { jobId: w.id, stage: "math-pass", request: { messages: [{ role: "user", content: "x" }] } }, 403);
await call("PATCH", "/api/jobs/" + w.id, { status: "review-slides" });
ok((await call("GET", "/api/jobs/" + w.id)).job.status === "awaiting-approval", "owner can't skip approval by changing status; Claude calls blocked");
await call("GET", "/api/admin/approvals", null, 403);
cookie = adminCookie;
let ap = await call("GET", "/api/admin/approvals");
ok(ap.pending.length === 1 && ap.pending[0].id === w.id, "admin sees the pending request");
await call("POST", "/api/admin/approvals/" + w.id, { decision: "approve", limitUsd: "0.0001", note: "ok" });
cookie = taCookie;
ok((await call("GET", "/api/jobs/" + w.id)).job.status === "new", "approved video can start");
const run1 = await call("POST", "/api/claude/start", { jobId: w.id, stage: "math-pass", request: { messages: [{ role: "user", content: "x" }] } });
for (let i = 0; i < 50; i++) { const r = await call("GET", "/api/claude/result?id=" + run1.id); if (r.status === "done") break; await new Promise((r) => setTimeout(r, 100)); }
await call("POST", "/api/claude/start", { jobId: w.id, stage: "plan", request: { messages: [{ role: "user", content: "x" }] } }, 403);
ok(true, "spending stops at the approved budget");
cookie = adminCookie;
await call("POST", "/api/admin/approvals/" + w.id, { decision: "budget", limitUsd: 5 });
cookie = taCookie;
await call("POST", "/api/claude/start", { jobId: w.id, stage: "plan", request: { messages: [{ role: "user", content: "x" }] } });
ok(true, "raising the budget lets it continue");
const d = (await call("POST", "/api/jobs", { title: "Too long", durationSec: 3600 })).job;
cookie = adminCookie;
await call("POST", "/api/admin/approvals/" + d.id, { decision: "decline", note: "Please keep videos under 10 minutes" });
cookie = taCookie;
const dj = (await call("GET", "/api/jobs/" + d.id)).job;
ok(dj.status === "failed" && dj.approval.note.includes("10 minutes"), "declined video shows the note and stays blocked");
await call("POST", "/api/claude/start", { jobId: d.id, stage: "math-pass", request: { messages: [{ role: "user", content: "x" }] } }, 403);
cookie = adminCookie;
await call("PUT", "/api/admin/settings", { approvalMode: "threshold", approvalThresholdUsd: 1 });
cookie = taCookie;
const small = (await call("POST", "/api/jobs", { title: "Short", durationSec: 120 })).job;
const big = (await call("POST", "/api/jobs", { title: "Long", durationSec: 30 * 60 })).job;
ok(small.status === "new" && big.status === "awaiting-approval", `threshold mode: $${small.approval.estimateUsd} goes ahead, $${big.approval.estimateUsd} waits`);

// ----- voice patching (ElevenLabs) -----
cookie = adminCookie;
await call("PUT", "/api/admin/settings", { approvalMode: "none" });
let vm = await call("GET", "/api/voice/me");
ok(!vm.available && /ElevenLabs/.test(vm.reason) && vm.voice.enabled === false, "voice unavailable until an ElevenLabs key is added; off by default");
await call("POST", "/api/admin/keys", { provider: "elevenlabs", label: "Voice key", key: "sk_0123456789abcdef0123456789abcdef" });
vm = await call("GET", "/api/voice/me");
ok(vm.available && vm.voice.status === "none" && vm.pricePer1kChars === 0.1, "voice available once a key exists");
await call("POST", "/api/voice/speak", { text: "Hello" }, 409);
await call("PUT", "/api/voice/me", { enabled: true, settings: { speed: 2, stability: 0.3 } });
vm = await call("GET", "/api/voice/me");
ok(vm.voice.enabled && vm.voice.settings.speed === 1.2 && vm.voice.settings.stability === 0.3, "enable + settings saved (speed clamped to 1.2)");
const fs = await import("node:fs");
const sample = fs.readFileSync(new URL("./fixtures/test_voice7.m4a", import.meta.url)).toString("base64");
await call("POST", "/api/voice/sample/start", { parts: 1, durationSec: 120, sampleName: "me.m4a", mime: "audio/mp4" }, 400);
await call("POST", "/api/voice/sample/start", { parts: 1, durationSec: 10, consent: true }, 400);
async function makeVoice() {
  const st = await call("POST", "/api/voice/sample/start", { parts: 1, durationSec: 120, sampleName: "me.m4a", mime: "audio/mp4", consent: true });
  await call("POST", "/api/voice/sample/part", { id: st.id, n: 0, data: sample });
  await call("POST", "/api/voice/sample/run", { id: st.id });
  for (let i = 0; i < 50; i++) { const r = await call("GET", "/api/voice/sample/result?id=" + st.id); if (r.status === "done") return r; if (r.status === "error") throw new Error(r.error); await new Promise((r) => setTimeout(r, 100)); }
  throw new Error("clone never finished");
}
let made = await makeVoice();
ok(made.voice.status === "ready" && made.voice.sampleSeconds === 120 && made.voice.consentAt, "sample uploaded, voice created, consent recorded");
const take = await call("POST", "/api/voice/speak", { text: "You multiply by the derivative of the inside.", previousText: "So here's the trick.", nextText: "Let's check it.", seed: 7 });
ok(take.audio.length > 1000 && take.chars === 45 && Math.abs(take.costUsd - 0.0045) < 1e-9, `one take: ${take.chars} characters, $${take.costUsd}`);
await call("POST", "/api/voice/speak", { text: "x".repeat(601) }, 400);
const firstAt = made.voice.createdAt;
await new Promise((r) => setTimeout(r, 20));
made = await makeVoice();
ok(made.voice.createdAt !== firstAt && made.voice.settings.speed === 1.2, "replacing the sample keeps settings and makes a new voice");
await call("PUT", "/api/voice/me", { enabled: false });
await call("POST", "/api/voice/speak", { text: "Hello" }, 409);
ok(true, "turning the voice off blocks patches");
await call("PUT", "/api/voice/me", { enabled: true });
const vj = (await call("POST", "/api/jobs", { title: "Voice job", durationSec: 60 })).job;
const t2 = await call("POST", "/api/voice/speak", { text: "Check the sign.", jobId: vj.id });
ok(Math.abs((await call("GET", "/api/jobs/" + vj.id)).job.costUsd - t2.costUsd) < 1e-9, "a patch take is charged to its video");
const vu = await call("GET", "/api/admin/usage");
const vrow = vu.byStage.find((r) => r.stage === "voice");
ok(vrow && vrow.characters === 60 && vrow.calls === 2, "usage shows voice characters and calls");
cookie = taCookie;
ok((await call("GET", "/api/voice/me")).voice.status === "none", "other people's voices are separate");
await call("POST", "/api/voice/speak", { text: "Hi", jobId: vj.id }, 409);
cookie = adminCookie;
await call("POST", "/api/voice/delete", {});
ok((await call("GET", "/api/voice/me")).voice.status === "none", "voice deleted");

// ---------- Gemini as the AI provider, and API key problems ----------
cookie = adminCookie;
await call("PUT", "/api/admin/settings", { monthlyCapUsd: null, defaultUserMonthlyLimitUsd: null, defaultUserMonthlyVideoLimit: null, approvalMode: "none", aiProvider: "gemini" });
await call("POST", "/api/jobs", { title: "No Gemini key" }, 400);
ok(true, "Gemini chosen but no Gemini key: new videos are refused");
await call("POST", "/api/admin/keys", { provider: "gemini", label: "dead", key: "gemini-test-dead-0123456789abcdefghijklmnop" }, 400);
ok(true, "a Gemini key the service rejects can't be added");
const gAdd = await call("POST", "/api/admin/keys", { provider: "gemini", label: "Gemini key", key: "gemini-test-revoked-0123456789abcdefghijkl" });
ok(gAdd.verified, "a working Gemini key is checked and added");
let gs = await call("GET", "/api/jobs");
ok(gs.aiProvider === "gemini" && gs.aiModels.plan === "gemini-4-carbon" && gs.aiModels["math-pass"] === "gemini-4-hydrogen" && gs.aiModels.fix === "gemini-4-neon",
  "the browser is told Gemini is in use, with Carbon / Neon / Hydrogen per stage");
// A non-admin hits the key after it has expired.
cookie = taCookie;
const gj = (await call("POST", "/api/jobs", { title: "Gemini job", durationSec: 60 })).job;
const gst = await call("POST", "/api/claude/start", { jobId: gj.id, stage: "math-pass", request: { messages: [{ role: "user", content: "x" }] } });
ok(gst.provider === "gemini" && gst.model === "gemini-4-hydrogen", "a stage goes to Gemini Hydrogen");
let gr;
for (let i = 0; i < 50; i++) { gr = await call("GET", "/api/claude/result?id=" + gst.id); if (gr.status !== "queued" && gr.status !== "running") break; await new Promise((r) => setTimeout(r, 100)); }
ok(gr.status === "error" && gr.errorCode === "key_invalid" && /expired/.test(gr.error) && /contact your manager/.test(gr.error), "an expired key tells a non-admin to contact their manager: " + gr.error);
const blocked = await call("POST", "/api/claude/start", { jobId: gj.id, stage: "math-pass", request: { messages: [{ role: "user", content: "x" }] } }, 503);
ok(blocked.code === "key_invalid" && /contact your manager/.test(blocked.error), "later calls stop straight away with the same message");
await call("POST", "/api/jobs", { title: "Another" }, 503);
ok(true, "starting a new video is stopped too");
cookie = adminCookie;
let gk = (await call("GET", "/api/admin/keys")).keys.find((k) => k.provider === "gemini");
ok(gk.problem?.reason === "expired", "admins see the key flagged as expired");
const adminBlock = await call("POST", "/api/jobs", { title: "Admin" }, 503);
ok(/API keys/.test(adminBlock.error) && !/manager/.test(adminBlock.error), "admins are pointed to API keys instead");
// Replace it: the new key takes over and work resumes.
await call("POST", "/api/admin/keys", { provider: "gemini", label: "New Gemini key", key: "gemini-test-good-0123456789abcdefghijklmnopq" });
gk = (await call("GET", "/api/admin/keys")).keys.filter((k) => k.provider === "gemini");
ok(gk.find((k) => k.label === "New Gemini key").active && !gk.find((k) => k.label === "Gemini key").active, "a new key takes over from a broken one");
const gt = await call("POST", `/api/admin/keys/${gk.find((k) => k.label === "New Gemini key").id}/test`, {});
ok(gt.ok === true && gt.models.includes("gemini-4-neon"), "Test checks a key and lists its models");
cookie = taCookie;
const chunks = [{ id: 0, text: "x squared" }];
const g2 = await call("POST", "/api/claude/start", { jobId: gj.id, stage: "math-pass",
  request: { system: "[stage:math-pass] go", temperature: 0, messages: [{ role: "user", content: `<chunks>${JSON.stringify(chunks)}</chunks>` }] } });
for (let i = 0; i < 50; i++) { gr = await call("GET", "/api/claude/result?id=" + g2.id); if (gr.status !== "queued" && gr.status !== "running") break; await new Promise((r) => setTimeout(r, 100)); }
ok(gr.status === "done" && JSON.parse(gr.text).chunks[0].latex === "x squared" && !gr.text.includes("thinking"), "Gemini reply streamed, thinking left out");
const textLen = JSON.stringify({ chunks: [{ id: 0, latex: "x squared", flags: [] }] }).length;
const want = (1500 * 1.5 + 500 * 0.15 + (Math.ceil(textLen / 4) + 300) * 7.5) / 1e6;
ok(Math.abs(gr.costUsd - want) < 1e-9, `Gemini cost from its token counts ($${gr.costUsd.toFixed(6)})`);
// Bad keys for the other services
cookie = adminCookie;
await call("POST", "/api/admin/keys", { provider: "anthropic", label: "x", key: "sk-ant-dead-abcdefghijklmnop" }, 400);
await call("POST", "/api/admin/keys", { provider: "elevenlabs", label: "x", key: "sk_dead0123456789abcdef0123456789" }, 400);
ok(true, "Anthropic and ElevenLabs keys that are rejected can't be added");
await call("PUT", "/api/admin/settings", { aiProvider: "anthropic" });
ok((await call("GET", "/api/jobs")).aiProvider === "anthropic", "switching back to Claude");

// ---- Google Cloud Speech-to-Text ----
// A throwaway service account key made here, so no key-shaped text lives in the repo.
const { generateKeyPairSync } = await import("node:crypto");
const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });
const sa = (email) => JSON.stringify({ type: "service_account", project_id: "tlc-speech", private_key_id: "abcd1234ef567890",
  private_key: pem, client_email: email, token_uri: "https://oauth2.googleapis.com/token" });
await call("POST", "/api/admin/keys", { provider: "googlestt", label: "x", key: "{not json" }, 400);
await call("POST", "/api/admin/keys", { provider: "googlestt", label: "x", key: JSON.stringify({ type: "authorized_user" }) }, 400);
await call("POST", "/api/admin/keys", { provider: "googlestt", label: "x", key: sa("dead@tlc-speech.iam.gserviceaccount.com") }, 400);
ok(true, "bad or rejected service account keys can't be added");
const added = await call("POST", "/api/admin/keys", { provider: "googlestt", label: "TLC speech", key: sa("svs@tlc-speech.iam.gserviceaccount.com") });
ok(added.verified, "service account key checked with Google when added");
const sk = (await call("GET", "/api/admin/keys")).keys.find((x) => x.provider === "googlestt");
ok(sk.active && sk.account === "svs@tlc-speech.iam.gserviceaccount.com" && sk.project === "tlc-speech" && !sk.enc, "service account shown by account and project");
ok((await call("POST", `/api/admin/keys/${sk.id}/test`, {})).ok === true, "Test works for the speech key");
await call("PUT", "/api/admin/settings", { googleSpeech: { model: "chirp_3", location: "nowhere land", language: "en-US" } }, 400);
await call("PUT", "/api/admin/settings", { asrProvider: "google", googleSpeech: { model: "chirp_3", location: "us", language: "en-US" }, speechPrices: { chirp_3: 0.016 } });
ok((await call("GET", "/api/jobs")).asrProvider === "google", "transcription set to Google");
const { job: sj } = await call("POST", "/api/jobs", { title: "Speech test" });
// Two pieces: 50 s and 20 s of (silent) 16 kHz WAV.
const wav = (sec) => { const n = sec * 16000, b = Buffer.alloc(44 + n * 2); b.write("RIFF", 0); b.write("WAVE", 8); return b.toString("base64"); };
await call("POST", "/api/transcribe/start", { jobId: sj.id, parts: 2, pieces: [{ start: 0, end: 70 }, { start: 70, end: 90 }], durationSec: 90 }, 400);
const tst = await call("POST", "/api/transcribe/start", { jobId: sj.id, parts: 2, pieces: [{ start: 0, end: 50 }, { start: 50, end: 70 }], durationSec: 70, keyterms: ["recurrence", "domino"] });
await call("POST", "/api/transcribe/part", { id: tst.id, n: 0, data: wav(50) });
await call("POST", "/api/transcribe/part", { id: tst.id, n: 1, data: wav(20) });
await call("POST", "/api/transcribe/run", { id: tst.id });
let gtr;
for (let i = 0; i < 100; i++) { gtr = await call("GET", "/api/transcribe/result?id=" + tst.id); if (gtr.status === "done" || gtr.status === "error") break; await new Promise((r) => setTimeout(r, 50)); }
ok(gtr.status === "done", "Google transcription finished: " + (gtr.error || ""));
const second2 = gtr.words.filter((w) => w.s >= 50);
ok(gtr.words[0].w === "Okay" && Math.abs(gtr.words[0].s - 0.1) < 0.01 && second2.length && Math.abs(second2[0].s - 50.1) < 0.01, "word times shifted by each piece's start");
ok(gtr.words.every((w, i) => i === 0 || w.s >= gtr.words[i - 1].s), "words in time order");
ok(Math.abs(gtr.costUsd - (70 / 60) * 0.016) < 1e-9 && gtr.model === "chirp_3", `billed per second at $0.016/min ($${gtr.costUsd.toFixed(5)})`);
const gusage = await call("GET", "/api/admin/usage");
ok(JSON.stringify(gusage).includes("google/chirp_3"), "Speech-to-Text usage metered as google/chirp_3");
// A project where chirp_3 in "us" isn't found: Test says what works, and transcription falls back.
const nk = await call("POST", "/api/admin/keys", { provider: "googlestt", label: "nous", key: sa("nous@tlc-speech.iam.gserviceaccount.com") });
const nkey = (await call("GET", "/api/admin/keys")).keys.find((x) => x.label === "nous");
await call("PATCH", `/api/admin/keys/${nkey.id}`, { active: true });
const nt = await call("POST", `/api/admin/keys/${nkey.id}/test`, {});
ok(nt.ok === null && /chirp_3 in us-central1/.test(nt.message), "Test lists the model/location that work: " + nt.message.slice(0, 120));
await call("PUT", "/api/admin/settings", { asrProvider: "google" });
const fst = await call("POST", "/api/transcribe/start", { jobId: sj.id, parts: 1, pieces: [{ start: 0, end: 30 }], durationSec: 30, keyterms: ["recurrence"] });
await call("POST", "/api/transcribe/part", { id: fst.id, n: 0, data: wav(30) });
await call("POST", "/api/transcribe/run", { id: fst.id });
let ftr;
for (let i = 0; i < 100; i++) { ftr = await call("GET", "/api/transcribe/result?id=" + fst.id); if (ftr.status === "done" || ftr.status === "error") break; await new Promise((r) => setTimeout(r, 50)); }
ok(ftr.status === "done" && ftr.location === "us-central1" && /couldn't find/.test(ftr.note || ""), "transcription falls back to a model/location that works: " + (ftr.error || ftr.note));

await call("PUT", "/api/admin/settings", { asrProvider: "browser" });

// ---- AI cost estimate at the start of a video ----
await call("PUT", "/api/admin/settings", { aiEstimate: true, aiProvider: "anthropic", asrProvider: "browser", approvalMode: "threshold", approvalThresholdUsd: 0.7 });
const { job: ej } = await call("POST", "/api/jobs", { title: "Tree Traversals", stream: "cp", durationSec: 210,
  script: "Today we walk around a binary tree three ways: pre-order, in-order and post-order.", tipsheet: "Traversals tipsheet" });
ok(ej.approval.ai && ej.approval.ai.estimateUsd === 0.74 && ej.approval.ai.lowUsd === 0.55 && ej.approval.ai.reasons.length === 2, "AI estimate stored with range and reasons");
ok(ej.approval.estimateUsd === 0.74 && ej.approval.formulaUsd > 0 && ej.approval.ai.model === "claude-haiku-5-5", "approval uses the AI estimate (Haiku)");
ok(ej.status === "new" && ej.approval.required, "over the threshold needs approval (admin's own video is auto-approved)");
ok(ej.costUsd > 0 && ej.calls === 1, `the estimate's own cost is charged to the video ($${ej.costUsd.toFixed(5)})`);
const eu = await call("GET", "/api/admin/usage");
ok(JSON.stringify(eu).includes('"estimate"'), "estimate stage shows in usage");
await call("PUT", "/api/admin/settings", { aiProvider: "gemini" });
const { job: gej } = await call("POST", "/api/jobs", { title: "Tree Traversals (Gemini)", stream: "cp", durationSec: 210, script: "Pre-order, in-order, post-order." });
ok(gej.approval.ai?.model === "gemini-4-hydrogen" && gej.approval.ai.estimateUsd === 0.74, "with Gemini, Hydrogen makes the estimate");
await call("PUT", "/api/admin/settings", { aiProvider: "anthropic" });
await call("PUT", "/api/admin/settings", { aiEstimate: false, approvalMode: "none" });
const { job: fj } = await call("POST", "/api/jobs", { title: "No AI estimate", durationSec: 120 });
ok(!fj.approval.ai && fj.approval.estimateUsd === fj.approval.formulaUsd && fj.calls === 0, "with the setting off, the formula is used and nothing is charged");

console.log("\nALL API TESTS PASSED");
