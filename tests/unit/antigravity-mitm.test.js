import { afterEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "module";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import { MITM_TOOLS } from "../../src/shared/constants/cliTools.js";

// config.js is the CJS MITM bundle module (dependency-isolated for the runtime copy).
const require = createRequire(import.meta.url);
const {
  MODEL_NO_MAP,
  isAntigravityWebSearch,
  isDefaultModelMapping,
  resolveMappedModel,
  blocksInferenceGatewayPassthrough,
  extractModel,
} = require("../../src/mitm/config.js");
const { decodeBody } = require("../../src/mitm/body.js");
const { rewriteCatalog, rewriteCatalogResponse } = require("../../src/mitm/antigravityCatalog.js");

describe("Antigravity startup when the inference gateway is required", () => {
  it.each(["googleSearch", "enterpriseWebSearch"])("lets native %s cross the generation endpoint", (searchTool) => {
    const req = { method: "POST", url: "/v1internal:generateContent?alt=json" };
    const body = Buffer.from(JSON.stringify({ requestType: "web_search", request: { tools: [{ [searchTool]: {} }] } }));
    const nativeSearch = isAntigravityWebSearch("antigravity", req, body);
    expect(nativeSearch).toBe(true);
    expect(blocksInferenceGatewayPassthrough("antigravity", req, nativeSearch)).toBe(false);
    expect(isAntigravityWebSearch("copilot", req, body)).toBe(false);
    expect(isAntigravityWebSearch("antigravity", { ...req, url: "/v1internal:streamGenerateContent" }, body)).toBe(false);
  });

  it.each([
    { request: { tools: [{ googleSearch: {} }] } },
    { requestType: "web_search", request: { tools: [{ functionDeclarations: [] }] } },
    { requestType: "web_search", request: { tools: [{ googleSearch: {}, functionDeclarations: [] }] } },
  ])("keeps ordinary or mixed inference on the gateway", (envelope) => {
    const req = { method: "POST", url: "/v1internal:generateContent" };
    const body = Buffer.from(JSON.stringify(envelope));
    expect(isAntigravityWebSearch("antigravity", req, body)).toBe(false);
    expect(blocksInferenceGatewayPassthrough("antigravity", req)).toBe(true);
  });

  it.each([
    "loadCodeAssist", "onboardUser", "fetchUserInfo", "fetchAdminControls",
    "fetchAvailableModels", "listExperiments", "retrieveUserQuotaSummary", "searchSnippets",
  ])(
    "lets the %s control request reach Antigravity",
    (action) => {
      const req = { method: "POST", url: "/v1internal:" + action + "?alt=json" };
      expect(blocksInferenceGatewayPassthrough("antigravity", req)).toBe(false);
      expect(blocksInferenceGatewayPassthrough("copilot", req)).toBe(true);
    },
  );

  it.each(["generateContent", "streamGenerateContent", "loadCodeAssistExtra", "searchSnippetsExtra", "unknownAction"])(
    "blocks direct passthrough for the %s request",
    (action) => {
      expect(blocksInferenceGatewayPassthrough("antigravity", {
        method: "POST", url: "/v1internal:" + action,
      })).toBe(true);
    },
  );
});

// All assertions below are grounded in a live MITM dump capture of Antigravity's
// streamGenerateContent requests (see AI_JOURNAL): the agent loop sends
// `gemini-3.5-flash-low`, tab-autocomplete sends `tab_jump_flash_lite_preview` /
// `tab_flash_lite_preview`.
describe("Antigravity MITM model handling", () => {
  const ag = MITM_TOOLS.antigravity;

  it("flags the out-of-box agent/Default model mandatory", () => {
    expect(ag.defaultModels.find((m) => m.id === "gemini-3.8-flash-medium")?.mandatory).toBe(true);
  });

  it("leaves models not proven auto-sent optional", () => {
    for (const id of ["gemini-3.1-pro-low", "claude-sonnet-4-6", "gpt-oss-120b-medium"]) {
      expect(ag.defaultModels.find((m) => m.id === id)?.mandatory).toBeFalsy();
    }
  });

  // Tab-autocomplete is latency-critical inline completion — it must passthrough natively,
  // never get re-routed onto a chat-model mapping by the broad `flash` pattern.
  it.each(["tab_jump_flash_lite_preview", "tab_flash_lite_preview"])(
    "excludes tab-autocomplete model '%s' from re-routing",
    (id) => {
      expect((MODEL_NO_MAP.antigravity || []).some((re) => re.test(id))).toBe(true);
    }
  );

  it("does not exclude real agent models from re-routing", () => {
    for (const id of ["gemini-3.8-flash-medium", "gemini-3.8-flash-high", "claude-sonnet-4-6"]) {
      expect((MODEL_NO_MAP.antigravity || []).some((re) => re.test(id))).toBe(false);
    }
  });
});

describe("Antigravity catalog context-window overrides", () => {
  const checkpointKey = "CASCADE_USE_EXPERIMENT_CHECKPOINTER";
  const checkpoint = (entry) => JSON.parse(entry.modelExperiments.experiments[checkpointKey].stringValue);
  const experiments = (config) => ({ experiments: { [checkpointKey]: { stringValue: JSON.stringify(config) } } });

  it("reserves output above the input limit for only the exact model slot", () => {
    const catalog = {
      models: {
        "gemini-4-hydrogen-tiered-xhigh": { displayName: "Hydrogen", maxTokens: 1048576, maxOutputTokens: 65536 },
        "gemini-3.8-flash-medium": { displayName: "Flash", maxTokens: 1000000 },
      },
    };

    const rewritten = rewriteCatalog(catalog, { "gemini-4-hydrogen-tiered-xhigh": 256000 });
    expect(rewritten.models["gemini-4-hydrogen-tiered-xhigh"].maxTokens).toBe(321536);
    expect(rewritten.models["gemini-4-hydrogen-tiered-xhigh"].maxOutputTokens).toBe(65536);
    expect(rewritten.models["gemini-3.8-flash-medium"].maxTokens).toBe(1000000);
  });

  it("supports array catalogs and preserves optional input-limit fields", () => {
    const rewritten = rewriteCatalog({
      models: [{ id: "models/gemini-4-hydrogen-high", maxTokens: 1048576, maxInputTokens: 1048576, inputTokenLimit: 1048576 }],
    }, { "gemini-4-hydrogen-high": 128000 });
    expect(rewritten.models[0]).toMatchObject({
      id: "models/gemini-4-hydrogen-high",
      maxTokens: 168000,
      maxInputTokens: 128000,
      inputTokenLimit: 128000,
    });
  });

  it("decodes a compressed response and returns identity-encoded JSON", async () => {
    const payload = Buffer.from(JSON.stringify({ models: {
      "gemini-4-hydrogen-high": { maxTokens: 1048576 },
    } }));
    const { gzipSync } = await import("node:zlib");
    const result = await rewriteCatalogResponse(
      gzipSync(payload),
      { "content-type": "application/json", "content-encoding": "gzip", "content-length": String(payload.length) },
      { __contextWindows: { "gemini-4-hydrogen-high": 192000 } },
    );
    expect(result.headers["content-encoding"]).toBeUndefined();
    const entry = JSON.parse(result.bodyBuffer.toString()).models["gemini-4-hydrogen-high"];
    expect(entry.maxTokens).toBe(232000);
    expect(checkpoint(entry).max_token_limit).toBe("192000");
    expect(result.headers["content-length"]).toBe(String(result.bodyBuffer.length));
  });

  it("uses the public map key and makes a 260K checkpoint fit the host input budget", () => {
    const source = {
      model: "MODEL_PLACEHOLDER_M12",
      id: "internal-id",
      maxTokens: 1048576,
      maxOutputTokens: 65536,
    };
    const catalog = { models: { "gemini-4-hydrogen-medium": source, untouched: { ...source } } };
    const before = JSON.stringify(catalog);
    const rewritten = rewriteCatalog(catalog, { "gemini-4-hydrogen-medium": 260000 });
    const entry = rewritten.models["gemini-4-hydrogen-medium"];
    const config = checkpoint(entry);
    expect(entry.maxTokens - Math.max(entry.maxOutputTokens, 40000)).toBe(260000);
    expect(config).toMatchObject({
      enabled: true,
      strategy: "CHECKPOINT_STRATEGY_SAME_MODEL",
      max_token_limit: "260000",
      token_threshold: "50000",
      max_output_tokens: "32768",
      checkpoint_model: "MODEL_PLACEHOLDER_M12",
      use_last_planner_model: true,
      use_model_reported_token_count: true,
      session_summary_prompt_override: "",
    });
    expect(rewritten.models.untouched).toBe(catalog.models.untouched);
    expect(JSON.stringify(catalog)).toBe(before);
  });

  it("inherits the active shared profile and replaces unsafe limits and summary routing", () => {
    const catalog = {
      sharedModelExperiments: {
        common: experiments({
          enabled: true,
          strategy: "CHECKPOINT_STRATEGY_SAME_MODEL",
          checkpoint_model: "MODEL_PLACEHOLDER_M1",
          max_token_limit: "1000000",
          token_threshold: "999999",
          max_output_tokens: "65536",
          include_artifact_snapshots: false,
          session_summary_prompt_override: "native model prompt",
          maxTokenLimit: "1000000",
          useLastPlannerModel: false,
          contextWindow: 1000000,
        }),
      },
      models: { slot: { model: "MODEL_PLACEHOLDER_M12", maxOutputTokens: 8192 } },
    };
    const config = checkpoint(rewriteCatalog(catalog, { slot: 240000 }).models.slot);
    expect(config).toMatchObject({
      max_token_limit: "240000",
      token_threshold: "50000",
      max_output_tokens: "8192",
      checkpoint_model: "MODEL_PLACEHOLDER_M12",
      include_artifact_snapshots: false,
      session_summary_prompt_override: "",
    });
    for (const key of ["maxTokenLimit", "useLastPlannerModel", "contextWindow"]) {
      expect(config).not.toHaveProperty(key);
    }
  });

  it("preserves per-model experiments and completes a disabled, partial checkpointer", () => {
    const source = {
      model: "MODEL_PLACEHOLDER_M3",
      modelExperiments: {
        extraMetadata: "keep",
        experiments: {
          unrelated: { boolValue: true },
          [checkpointKey]: { stringValue: JSON.stringify({ enabled: false, is_sync: false }) },
        },
      },
    };
    const entry = rewriteCatalog({ models: { slot: source } }, { slot: 260000 }).models.slot;
    expect(checkpoint(entry)).toMatchObject({ enabled: true, is_sync: false, max_user_requests: 10 });
    expect(entry.modelExperiments.extraMetadata).toBe("keep");
    expect(entry.modelExperiments.experiments.unrelated).toEqual({ boolValue: true });
  });

  it.each(["broken JSON", "null", "[]"])("recovers a malformed profile: %s", (raw) => {
    const entry = rewriteCatalog({ models: { slot: {
      model: "MODEL_PLACEHOLDER_M3",
      modelExperiments: { experiments: { [checkpointKey]: { stringValue: raw } } },
    } } }, { slot: 260000 }).models.slot;
    expect(checkpoint(entry)).toMatchObject({ enabled: true, max_token_limit: "260000" });
  });

  it("uses an active native profile when the mapped slot has none", () => {
    const native = { modelExperiments: experiments({
      enabled: true,
      strategy: "CHECKPOINT_STRATEGY_SAME_MODEL",
      checkpoint_model: "MODEL_PLACEHOLDER_M1",
      include_conversation_log: true,
    }) };
    const catalog = { models: { native, slot: { model: "MODEL_PLACEHOLDER_M2" } } };
    const rewritten = rewriteCatalog(catalog, { slot: 260000 });
    expect(checkpoint(rewritten.models.slot)).toMatchObject({
      checkpoint_model: "MODEL_PLACEHOLDER_M2", include_conversation_log: true,
    });
    expect(rewritten.models.native).toBe(native);
  });

  it("keeps small context and output budgets valid without inheriting a different model", () => {
    const entry = rewriteCatalog({ models: { slot: { maxOutputTokens: 2048 } } }, { slot: 3000 }).models.slot;
    const config = checkpoint(entry);
    expect(Number(config.token_threshold)).toBeLessThan(3000);
    expect(Number(config.max_output_tokens)).toBeLessThan(3000);
    expect(Number(config.max_output_tokens)).toBeLessThanOrEqual(2048);
    expect(config).not.toHaveProperty("checkpoint_model");
  });

  it.each([0, 1, -5, 1.5, "260000", Number.MAX_SAFE_INTEGER])("ignores invalid or overflowing capacity %j", (limit) => {
    const entry = { maxTokens: 1000000 };
    expect(rewriteCatalog({ models: { slot: entry } }, { slot: limit }).models.slot).toBe(entry);
  });

  it("does not rewrite a catalog when no context overrides are configured", async () => {
    expect(await rewriteCatalogResponse(Buffer.from("{}"), {}, {})).toBeNull();
  });
});

describe("Antigravity MITM 'default' keyword passthrough", () => {
  it.each(["default", "DEFAULT", "Default", " default ", "\tdefault\n"])(
    "recognizes %j as a default passthrough mapping",
    (value) => {
      expect(isDefaultModelMapping(value)).toBe(true);
    },
  );

  it.each(["", "   ", null, undefined, "ag/gemini-3.8-flash", "default-model", "provider/default"])(
    "does not treat %j as a default passthrough mapping",
    (value) => {
      expect(isDefaultModelMapping(value)).toBe(false);
    },
  );

  it("allows Antigravity chat requests to passthrough when allowDefaultPassthrough is true", () => {
    for (const action of ["generateContent", "streamGenerateContent"]) {
      const req = { method: "POST", url: `/v1internal:${action}` };
      expect(blocksInferenceGatewayPassthrough("antigravity", req, false, true)).toBe(false);
      expect(blocksInferenceGatewayPassthrough("antigravity", req, false, false)).toBe(true);
    }
  });

  it("resolves 'default' for mapped slots while keeping unmapped slots null (blocked)", () => {
    const aliases = {
      "gemini-3.8-flash-medium": "default",
      "gemini-4-hydrogen-high": "ag/gemini-4-hydrogen-high",
    };

    // Mapped to 'default' -> passthrough to official Antigravity
    expect(resolveMappedModel("antigravity", "gemini-3.8-flash-medium", aliases)).toBe("default");
    expect(resolveMappedModel("antigravity", "gemini-default", aliases)).toBe("default");
    expect(
      resolveMappedModel("antigravity", "gemini-3.8-flash-tiered", aliases),
    ).toBe(null);

    // Mapped to 9Router model -> routed through 9Router
    expect(resolveMappedModel("antigravity", "gemini-4-hydrogen", aliases)).toBe("ag/gemini-4-hydrogen-high");

    // Unmapped slots -> null (stays blocked when gateway is required)
    expect(resolveMappedModel("antigravity", "claude-sonnet-4-6", aliases)).toBe(null);
    expect(resolveMappedModel("antigravity", "gemini-3.8-flash-high", aliases)).toBe(null);
  });

  it("resolves tiered flash model to 'default' when the matching tier slot is 'default'", () => {
    const aliases = { "gemini-3.8-flash-medium": "default" };
    const reqUrl = "/v1internal:streamGenerateContent";
    const body = Buffer.from(JSON.stringify({
      model: "gemini-3.8-flash-tiered",
      request: { generationConfig: { thinkingConfig: { thinkingLevel: "medium" } } },
    }));
    const extracted = extractModel(reqUrl, body);
    expect(extracted).toBe("gemini-3.8-flash-medium");
    const mapped = resolveMappedModel("antigravity", extracted, aliases);
    expect(isDefaultModelMapping(mapped)).toBe(true);
    expect(blocksInferenceGatewayPassthrough("antigravity", { method: "POST", url: reqUrl }, false, true)).toBe(false);
  });
});

describe("MITM request body decoding", () => {
  const payload = Buffer.from(JSON.stringify({
    model: "gemini-4-hydrogen-medium",
    request: { contents: [{ role: "user", parts: [{ text: "hello" }] }] },
  }));

  it.each([
    ["gzip", gzipSync(payload)],
    ["x-gzip", gzipSync(payload)],
    ["deflate", deflateSync(payload)],
    ["br", brotliCompressSync(payload)],
  ])("decodes %s bodies before model extraction", async (encoding, encoded) => {
    const decoded = await decodeBody(encoded, encoding);
    expect(decoded.equals(payload)).toBe(true);
    expect(extractModel("/v1internal:streamGenerateContent", decoded)).toBe("gemini-4-hydrogen-medium");
  });

  it("decodes stacked content-encodings in reverse order", async () => {
    const encoded = brotliCompressSync(gzipSync(payload));
    expect((await decodeBody(encoded, "gzip, br")).equals(payload)).toBe(true);
  });

  it("leaves identity and absent encodings untouched", async () => {
    expect((await decodeBody(payload, undefined)).equals(payload)).toBe(true);
    expect((await decodeBody(payload, "identity")).equals(payload)).toBe(true);
  });

  it("rejects unknown encodings instead of treating them as JSON", async () => {
    await expect(decodeBody(payload, "made-up")).rejects.toThrow("Unsupported content-encoding");
  });
});

describe("Antigravity MITM strict slot resolution", () => {
  const hydrogenAliases = {
    "gemini-4-hydrogen-tiered-high": "subq-ai/subq-savant-1.4(low)",
    "gemini-4-hydrogen-tiered-xhigh": "subq-ai/subq-savant-1.4(high)",
  };

  it.each([
    ["gemini-4-hydrogen-tiered-high", "subq-ai/subq-savant-1.4(low)"],
    ["gemini-4-hydrogen-tiered-xhigh", "subq-ai/subq-savant-1.4(high)"],
  ])("routes the mapped wire ID %s to its exact target", (model, expected) => {
    expect(resolveMappedModel("antigravity", model, hydrogenAliases)).toBe(expected);
  });

  it.each([
    "gemini-4-hydrogen-tiered",
    "gemini-4-hydrogen-tiered-low",
    "gemini-4-hydrogen-tiered-medium",
    "gemini-4-hydrogen-tiered-ultra",
    "gemini",
    "gemini-4",
    "gemini-4-hydrogen",
  ])("does not prefix-map unmapped ID %s to a neighboring slot", (model) => {
    expect(resolveMappedModel("antigravity", model, hydrogenAliases)).toBe(null);
  });

  it("keeps unrelated Gemini 4 families blocked even when flash/pro fallbacks are mapped", () => {
    const aliases = {
      "gemini-3.8-flash-high": "subq/flash",
      "gemini-pro-agent": "subq/pro",
      "gemini-4-hydrogen-tiered-high": "subq/hydrogen",
    };
    for (const model of [
      "gemini-4-argon-medium",
      "gemini-4-carbon-medium",
      "gemini-4-neon-high",
      "gemini-3.8-flash-medium",
    ]) {
      expect(resolveMappedModel("antigravity", model, aliases)).toBe(null);
    }
  });

  it("treats blank alias values as unmapped and trims real values", () => {
    const aliases = {
      "gemini-4-hydrogen-low": "   ",
      "gemini-4-hydrogen-high": "  default  ",
    };
    expect(resolveMappedModel("antigravity", "gemini-4-hydrogen-low", aliases)).toBe(null);
    expect(resolveMappedModel("antigravity", "gemini-4-hydrogen-high", aliases)).toBe("default");
  });

  it("extracts explicit tiered hydrogen wire IDs and generic tiered thinking levels", () => {
    const url = "/v1internal:streamGenerateContent";
    expect(extractModel(url, Buffer.from(JSON.stringify({ model: "gemini-4-hydrogen-tiered-high" }))))
      .toBe("gemini-4-hydrogen-tiered-high");
    expect(extractModel(url, Buffer.from(JSON.stringify({ model: "gemini-4-hydrogen-tiered-xhigh" }))))
      .toBe("gemini-4-hydrogen-tiered-xhigh");
    expect(extractModel(url, Buffer.from(JSON.stringify({
      model: "gemini-4-hydrogen-tiered",
      request: { generationConfig: { thinkingConfig: { thinkingLevel: "xhigh" } } },
    })))).toBe("gemini-4-hydrogen-tiered-xhigh");
    expect(extractModel(url, Buffer.from(JSON.stringify({ model: "gemini-4-hydrogen-tiered" }))))
      .toBe("gemini-4-hydrogen-tiered-high");
  });

  it("exposes the tiered XHigh slot in MITM_TOOLS", () => {
    const ag = MITM_TOOLS.antigravity;
    expect(ag.modelAliases).toContain("gemini-4-hydrogen-tiered-xhigh");
    expect(ag.defaultModels.find((m) => m.id === "gemini-4-hydrogen-tiered-xhigh")?.alias)
      .toBe("gemini-4-hydrogen-tiered-xhigh");
  });
});

describe("Antigravity MITM handler mapped-model enforcement", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([
    ["missing model field", { request: { contents: [] } }],
    ["empty model field", { model: "", request: { contents: [] } }],
    ["different model field", { model: "gemini-4-hydrogen-low", request: { contents: [] } }],
  ])("rewrites %s to the resolved mapping before calling 9Router", async (_, body) => {
    const requireHandler = createRequire(import.meta.url);
    const { intercept } = requireHandler("../../src/mitm/handlers/antigravity.js");
    const fetchMock = vi.fn(async () => new Response(
      'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { "content-type": "text/event-stream" } },
    ));
    vi.stubGlobal("fetch", fetchMock);
    const res = {
      destroyed: false,
      headersSent: false,
      once() {},
      off() {},
      writeHead() {},
      write() {},
      end() {},
    };
    await intercept(
      { url: "/v1internal:streamGenerateContent?alt=sse", headers: {} },
      res,
      Buffer.from(JSON.stringify(body)),
      "subq-ai/subq-savant-1.4(low)",
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.model).toBe("subq-ai/subq-savant-1.4(low)");
  });
});
