// Makes one queued AI call (Claude or Gemini), streams the reply, and records usage + cost.
import {
  reqStore, jobsStore, usageStore, getSettings, decrypt, costOf, nowIso, monthOf, newId, activeKey,
} from "./lib.mjs";
import { checkKeyResponse, PROVIDER_NAMES } from "./keys.mjs";

// Reads a server-sent event stream and calls onEvent with each parsed `data:` payload.
async function readSSE(body, onEvent) {
  let buf = "";
  const dec = new TextDecoder();
  const flush = (block) => {
    const data = block.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("");
    if (data && data !== "[DONE]") onEvent(JSON.parse(data));
  };
  for await (const chunk of body) {
    buf += dec.decode(chunk, { stream: true }).replace(/\r\n/g, "\n");
    let i;
    while ((i = buf.indexOf("\n\n")) >= 0) { flush(buf.slice(0, i)); buf = buf.slice(i + 2); }
  }
  if (buf.trim()) flush(buf);
}

async function failed(provider, key, resp, owner) {
  const t = await resp.text();
  await checkKeyResponse(provider, key, resp.status, t, owner); // throws a clear message if the key is at fault
  let msg = t;
  try { msg = JSON.parse(t).error?.message || t; } catch {}
  throw new Error(`${PROVIDER_NAMES[provider]} API error ${resp.status}: ${msg}`.slice(0, 600));
}

// ---------- Claude ----------
async function callClaude(r, key, fetcher) {
  const req = r.request;
  const payload = {
    model: r.model, max_tokens: req.max_tokens, stream: true, messages: req.messages,
    ...(req.system ? { system: [{ type: "text", text: req.system, cache_control: { type: "ephemeral" } }] } : {}),
    ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
  };
  const resp = await fetcher("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": decrypt(key.enc), "anthropic-version": "2023-06-01" },
    body: JSON.stringify(payload),
  });
  if (!resp.ok) await failed("anthropic", key, resp, r.owner);
  let text = "", usage = {}, stopReason = null;
  await readSSE(resp.body, (ev) => {
    if (ev.type === "message_start") usage = { ...ev.message.usage };
    else if (ev.type === "content_block_delta" && ev.delta?.type === "text_delta") text += ev.delta.text;
    else if (ev.type === "message_delta") { usage = { ...usage, ...ev.usage }; stopReason = ev.delta?.stop_reason || stopReason; }
    else if (ev.type === "error") throw new Error(ev.error?.message || "Stream error");
  });
  return { text, usage, stopReason };
}

// ---------- Gemini ----------
// The pipeline sends Claude-style messages; this turns them into Gemini's format.
function toGeminiContents(messages) {
  return messages.map((m) => {
    const blocks = typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content || [];
    const parts = blocks.map((b) => b.type === "image" && b.source?.type === "base64"
      ? { inlineData: { mimeType: b.source.media_type, data: b.source.data } }
      : { text: b.text ?? "" });
    return { role: m.role === "assistant" ? "model" : "user", parts };
  });
}
async function callGemini(r, key, fetcher) {
  const req = r.request;
  const payload = {
    contents: toGeminiContents(req.messages),
    ...(req.system ? { systemInstruction: { parts: [{ text: req.system }] } } : {}),
    // Gemini counts thinking against the output limit, so leave room for it on top of the reply.
    generationConfig: { maxOutputTokens: Math.min(65536, req.max_tokens + 16000) },
  };
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(r.model)}:streamGenerateContent?alt=sse`;
  const resp = await fetcher(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": decrypt(key.enc) },
    body: JSON.stringify(payload),
  });
  if (!resp.ok) await failed("gemini", key, resp, r.owner);
  let text = "", meta = {}, finish = null;
  await readSSE(resp.body, (ev) => {
    if (ev.error) throw new Error(ev.error.message || "Stream error");
    const c = ev.candidates?.[0];
    for (const p of c?.content?.parts || []) if (p.text && !p.thought) text += p.text;
    if (c?.finishReason) finish = c.finishReason;
    if (ev.usageMetadata) meta = ev.usageMetadata;
    if (ev.promptFeedback?.blockReason) throw new Error(`Gemini blocked the request (${ev.promptFeedback.blockReason})`);
  });
  if (finish && !["STOP", "MAX_TOKENS"].includes(finish)) throw new Error(`Gemini stopped early (${finish})`);
  const cached = meta.cachedContentTokenCount || 0;
  const usage = { // Claude-style counts, so pricing and metering work the same way
    input_tokens: Math.max(0, (meta.promptTokenCount || 0) - cached),
    cache_read_input_tokens: cached, cache_creation_input_tokens: 0,
    output_tokens: (meta.candidatesTokenCount || 0) + (meta.thoughtsTokenCount || 0),
  };
  return { text, usage, stopReason: finish === "MAX_TOKENS" ? "max_tokens" : "end_turn" };
}

// One AI call without the request queue (used for the quick cost estimate).
export const callAI = (provider, r, key, fetcher) => (provider === "gemini" ? callGemini(r, key, fetcher) : callClaude(r, key, fetcher));

export async function runRequest(id) {
  const rs = reqStore();
  const r = await rs.get(id, { type: "json" });
  if (!r || r.status !== "queued") return;
  r.status = "running";
  r.startedAt = nowIso();
  await rs.setJSON(id, r);

  try {
    const s = await getSettings();
    const provider = r.provider || "anthropic";
    const key = activeKey(s, provider);
    if (!key) throw new Error(`No active ${PROVIDER_NAMES[provider]} API key`);
    const fetcher = globalThis.__SVS_FETCH || fetch;
    const { text, usage, stopReason } = provider === "gemini" ? await callGemini(r, key, fetcher) : await callClaude(r, key, fetcher);

    const cost = costOf(s.prices, r.model, usage) ?? 0;
    const ts = nowIso();
    await usageStore().setJSON(`${monthOf()}/${ts}-${newId()}`, {
      ts, user: r.owner, jobId: r.jobId, jobTitle: r.jobTitle, stage: r.stage, model: r.model, provider,
      input: usage.input_tokens || 0, output: usage.output_tokens || 0,
      cacheWrite: usage.cache_creation_input_tokens || 0, cacheRead: usage.cache_read_input_tokens || 0,
      costUsd: cost, priced: s.prices[r.model] ? true : false,
    });
    const js = jobsStore();
    const job = await js.get(r.jobId, { type: "json" });
    if (job) {
      job.costUsd = (job.costUsd || 0) + cost;
      job.calls = (job.calls || 0) + 1;
      await js.setJSON(job.id, job);
    }
    Object.assign(r, { status: "done", text, usage, costUsd: cost, stopReason, finishedAt: nowIso() });
    delete r.request; // don't keep prompts longer than needed
    await rs.setJSON(id, r);
  } catch (e) {
    console.error(e);
    Object.assign(r, { status: "error", error: String(e.message || e), finishedAt: nowIso(),
      ...(e.code ? { errorCode: e.code, provider: e.provider } : {}) });
    delete r.request;
    await rs.setJSON(id, r);
  }
}
