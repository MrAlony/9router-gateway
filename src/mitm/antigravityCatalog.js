// Antigravity model-catalog response helpers.
//
// The catalog advertises model capacity to the IDE.  This is intentionally
// separate from request routing: a MITM alias chooses the upstream model,
// while a context-window override tells Antigravity when it should compact.
const { decodeBody } = require("./body");

const CONTEXT_WINDOWS_KEY = "__contextWindows";

function normalizedModelId(value) {
  if (typeof value !== "string") return null;
  const id = value.trim().replace(/^models\//, "");
  return id || null;
}

function contextWindowFor(modelId, contextWindows) {
  const id = normalizedModelId(modelId);
  if (!id || !contextWindows || typeof contextWindows !== "object") return null;
  const key = Object.keys(contextWindows).find((candidate) => normalizedModelId(candidate) === id);
  if (!key) return null;
  const value = contextWindows[key];
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function modelIdFromEntry(key, entry) {
  return normalizedModelId(
    entry?.id || entry?.model || entry?.name || key,
  );
}

function applyContextWindow(entry, contextWindow) {
  if (!entry || typeof entry !== "object" || !contextWindow) return entry;
  const next = { ...entry, maxTokens: contextWindow };

  // Preserve consistency for catalog variants that expose an input-capacity
  // field in addition to the Antigravity-standard maxTokens field. Do not add
  // optional schema fields that the upstream response did not contain.
  for (const field of ["maxInputTokens", "inputTokenLimit"]) {
    if (Object.prototype.hasOwnProperty.call(entry, field)) next[field] = contextWindow;
  }
  return next;
}

function rewriteCatalog(data, contextWindows) {
  if (!data || typeof data !== "object") return data;
  const next = Array.isArray(data) ? [...data] : { ...data };
  const models = data.models;

  if (Array.isArray(models)) {
    next.models = models.map((entry) => {
      const id = modelIdFromEntry(null, entry);
      return applyContextWindow(entry, contextWindowFor(id, contextWindows));
    });
  } else if (models && typeof models === "object") {
    next.models = Object.fromEntries(Object.entries(models).map(([key, entry]) => [
      key,
      applyContextWindow(entry, contextWindowFor(modelIdFromEntry(key, entry), contextWindows)),
    ]));
  }

  return next;
}

function headerValue(headers, name) {
  const wanted = name.toLowerCase();
  const key = Object.keys(headers || {}).find((candidate) => candidate.toLowerCase() === wanted);
  return key ? headers[key] : undefined;
}

function removeHeader(headers, name) {
  const next = { ...headers };
  const wanted = name.toLowerCase();
  for (const key of Object.keys(next)) {
    if (key.toLowerCase() === wanted) delete next[key];
  }
  return next;
}

/**
 * Rewrite a fetchAvailableModels response using configured slot capacities.
 * The returned body is identity-encoded JSON so callers do not have to
 * re-compress it after changing the payload.
 */
async function rewriteCatalogResponse(bodyBuffer, headers, aliases) {
  const contextWindows = aliases?.[CONTEXT_WINDOWS_KEY];
  if (!contextWindows || typeof contextWindows !== "object") return null;

  const encoding = headerValue(headers, "content-encoding");
  const decoded = await decodeBody(bodyBuffer, encoding);
  let data;
  try {
    data = JSON.parse(decoded.toString("utf8"));
  } catch {
    return null;
  }

  const rewritten = rewriteCatalog(data, contextWindows);
  const output = Buffer.from(JSON.stringify(rewritten));
  const outputHeaders = removeHeader(removeHeader(headers, "content-encoding"), "content-length");
  outputHeaders["content-length"] = String(output.length);
  return { bodyBuffer: output, headers: outputHeaders };
}

module.exports = {
  CONTEXT_WINDOWS_KEY,
  rewriteCatalog,
  rewriteCatalogResponse,
};
