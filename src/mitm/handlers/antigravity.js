const { err, createResponseDumper } = require("../logger");
const { IS_DEV } = require("../config");
const { fetchRouter, pipeSSE } = require("./base");

async function collectGeneration(routerRes) {
  const candidates = new Map();
  const response = {};
  for (const line of (await routerRes.text()).split("\n")) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    const event = JSON.parse(data);
    if (event.error) throw new Error(event.error.message || "Antigravity generation failed");
    if (!event.response) continue;
    const { candidates: chunkCandidates, ...metadata } = event.response;
    Object.assign(response, metadata);
    for (const [position, chunk] of (chunkCandidates || []).entries()) {
      const index = chunk.index ?? position;
      const { content, ...fields } = chunk;
      const candidate = candidates.get(index) || {};
      Object.assign(candidate, fields);
      if (content) {
        const { parts, ...contentFields } = content;
        candidate.content ||= { parts: [] };
        Object.assign(candidate.content, contentFields);
        for (const part of parts || []) {
          if (typeof part.text === "string" && !part.text && Object.keys(part).length === 1) continue;
          const last = candidate.content.parts.at(-1);
          if (last && typeof last.text === "string" && typeof part.text === "string" &&
              Object.keys(last).length === 1 && Object.keys(part).length === 1) {
            last.text += part.text;
          } else {
            candidate.content.parts.push(part);
          }
        }
      }
      candidates.set(index, candidate);
    }
  }
  if (!candidates.size && !Object.keys(response).length) {
    throw new Error("Antigravity generation returned no response");
  }
  if (candidates.size) response.candidates = [...candidates.values()];
  return Response.json({ response });
}

/**
 * Intercept Antigravity request — forward Gemini body as-is to /v1/chat/completions.
 * Router auto-detects format via body.userAgent==="antigravity" + body.request.contents,
 * runs antigravity→openai→provider→openai→antigravity translators internally.
 */
async function intercept(req, res, bodyBuffer, mappedModel) {
  const dumper = IS_DEV ? createResponseDumper(req, "intercept-antigravity") : null;
  const isStream = req.url.includes(":streamGenerateContent");
  const isGenerate = req.url.split("?")[0].endsWith(":generateContent");
  const client = new AbortController();
  const onClose = () => client.abort();
  res.once("close", onClose);
  try {
    const body = JSON.parse(bodyBuffer.toString());
    if (mappedModel) body.model = mappedModel;
    // Keep the upstream stream so it uses the same translation as streaming
    // turns; the generateContent client needs a single JSON response instead.
    if (isGenerate) body.stream = true;

    const routerRes = await fetchRouter(body, "/v1/chat/completions", req.headers, client.signal);
    if (isGenerate && routerRes.ok && routerRes.headers.get("content-type")?.includes("text/event-stream")) {
      return await pipeSSE(await collectGeneration(routerRes), res, dumper);
    }
    await pipeSSE(routerRes, res, dumper);
  } catch (error) {
    if (client.signal.aborted || res.destroyed) return;
    err(`[antigravity] ${error.message}`);
    if (dumper) { dumper.writeChunk(`\n[ERROR] ${error.message}\n`); dumper.end(); }
    // For stream endpoint, send SSE error chunk so SDK doesn't hang waiting
    if (isStream) {
      if (!res.headersSent) res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ error: { message: error.message } })}\r\n\r\n`);
    } else {
      if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: error.message, type: "mitm_error" } }));
    }
  } finally {
    res.off("close", onClose);
  }
}

module.exports = { intercept };
