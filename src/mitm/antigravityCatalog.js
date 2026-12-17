// Antigravity model-catalog response helpers.
//
// The catalog advertises model capacity to the IDE.  This is intentionally
// separate from request routing: a MITM alias chooses the upstream model,
// while a context-window override tells Antigravity when it should compact.
const { decodeBody } = require("./body");

const CONTEXT_WINDOWS_KEY = "__contextWindows";
const CHECKPOINTER_EXPERIMENT_KEY = "CASCADE_USE_EXPERIMENT_CHECKPOINTER";
const CHECKPOINT_STRATEGY = "CHECKPOINT_STRATEGY_SAME_MODEL";
const HOST_OUTPUT_RESERVE = 40000;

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
  return Number.isSafeInteger(value) && value > 1 ? value : null;
}

function modelIdFromEntry(key, entry) {
  // Object-map keys are Antigravity's public slot IDs. `model` is an internal
  // MODEL_PLACEHOLDER_M* and does not match the configured slot.
  return normalizedModelId(key || entry?.id || entry?.model || entry?.name);
}

function parseCheckpointer(modelExperiments) {
  const experiment = modelExperiments?.experiments?.[CHECKPOINTER_EXPERIMENT_KEY];
  if (!experiment || typeof experiment.stringValue !== "string") return null;
  try {
    const config = JSON.parse(experiment.stringValue);
    return config && typeof config === "object" && !Array.isArray(config) ? config : null;
  } catch {
    return null;
  }
}

function checkpointerTemplate(data) {
  const candidates = [
    ...Object.values(data.models || {}).map((entry) => entry?.modelExperiments),
    ...Object.values(data.sharedModelExperiments || {}),
  ];
  for (const experiments of candidates) {
    const config = parseCheckpointer(experiments);
    if (config?.enabled === true && config.strategy === CHECKPOINT_STRATEGY) return config;
  }
  return null;
}

function checkpointDefaults() {
  // Community-verified Antigravity CheckpointConfig shape (agy-byom PR #40,
  // Desktop 2.38/2.39). The experiment contains a snake_case JSON string.
  return {
    strategy: CHECKPOINT_STRATEGY,
    max_token_limit: "200000",
    token_threshold: "50000",
    max_overhead_ratio: "0.15",
    enabled: true,
    max_output_tokens: "32768",
    use_last_planner_model: true,
    is_sync: true,
    max_user_requests: 10,
    include_last_user_message: true,
    include_conversation_log: false,
    include_running_task_snapshots: true,
    include_subagent_snapshots: true,
    include_artifact_snapshots: true,
    retry_config: {
      max_retries: 4,
      initial_sleep_duration_ms: 1000,
      exponential_multiplier: 2,
      include_error_feedback: false,
    },
    session_summary_prompt_override: "",
    use_model_reported_token_count: true,
  };
}

function rewriteCheckpointConfig(entry, contextWindow, maxOutputTokens, template) {
  const previous = parseCheckpointer(entry.modelExperiments);
  const config = { ...checkpointDefaults(), ...(previous || template) };
  // Antigravity expects snake_case CheckpointConfig keys in this JSON string.
  for (const key of ["maxTokenLimit", "tokenThreshold", "maxOutputTokens", "checkpointModel", "useLastPlannerModel", "useModelReportedTokenCount", "sessionSummaryPromptOverride", "context_window", "contextWindow"]) {
    delete config[key];
  }
  config.enabled = true;
  config.strategy = CHECKPOINT_STRATEGY;
  config.max_token_limit = String(contextWindow);
  const threshold = Math.min(50000, Math.max(4096, Math.floor(contextWindow / 4)));
  config.token_threshold = String(threshold < contextWindow ? threshold : Math.max(1, Math.floor(contextWindow / 2)));
  config.max_output_tokens = String(Math.max(1, Math.min(32768, maxOutputTokens, contextWindow - 1)));
  // Bind compaction to this exact public model slot, not a native fallback slot.
  if (typeof entry.model === "string" && entry.model) config.checkpoint_model = entry.model;
  else delete config.checkpoint_model;
  config.use_last_planner_model = true;
  config.use_model_reported_token_count = true;
  config.session_summary_prompt_override = "";

  const experiments = entry.modelExperiments?.experiments || {};
  return {
    ...entry,
    modelExperiments: {
      ...(entry.modelExperiments || {}),
      experiments: {
        ...experiments,
        [CHECKPOINTER_EXPERIMENT_KEY]: {
          ...(experiments[CHECKPOINTER_EXPERIMENT_KEY] || {}),
          stringValue: JSON.stringify(config),
        },
      },
    },
  };
}

function applyContextWindow(entry, contextWindow, template) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry) || !contextWindow) return entry;
  const outputTokens = Number.isSafeInteger(entry.maxOutputTokens) && entry.maxOutputTokens > 0
    ? entry.maxOutputTokens
    : 0;
  const reserve = Math.max(outputTokens, HOST_OUTPUT_RESERVE);
  if (!Number.isSafeInteger(contextWindow + reserve)) return entry;
  // The host rejects CheckpointConfig.max_token_limit above
  // maxTokens - max(maxOutputTokens, 40000). Advertise input + reserve so the
  // requested input limit remains physically valid without lowering output.
  const next = { ...entry, maxTokens: contextWindow + reserve };

  // Preserve consistency for catalog variants that expose an input-capacity
  // field in addition to the Antigravity-standard maxTokens field. Do not add
  // optional schema fields that the upstream response did not contain.
  for (const field of ["maxInputTokens", "inputTokenLimit"]) {
    if (Object.prototype.hasOwnProperty.call(entry, field)) next[field] = contextWindow;
  }
  return rewriteCheckpointConfig(next, contextWindow, outputTokens || 32768, template);
}

function rewriteCatalog(data, contextWindows) {
  if (!data || typeof data !== "object") return data;
  const next = Array.isArray(data) ? [...data] : { ...data };
  const models = data.models;
  const template = checkpointerTemplate(data);

  if (Array.isArray(models)) {
    next.models = models.map((entry) => {
      const id = modelIdFromEntry(null, entry);
      return applyContextWindow(entry, contextWindowFor(id, contextWindows), template);
    });
  } else if (models && typeof models === "object") {
    next.models = Object.fromEntries(Object.entries(models).map(([key, entry]) => [
      key,
      applyContextWindow(entry, contextWindowFor(modelIdFromEntry(key, entry), contextWindows), template),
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
