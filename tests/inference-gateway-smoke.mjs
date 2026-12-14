import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";

async function listen(handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, url: "http://127.0.0.1:" + server.address().port };
}

const scratch = resolve(".scratch");
await mkdir(scratch, { recursive: true });
const dataDir = await mkdtemp(join(scratch, "gateway-smoke-"));
const reservation = await listen(() => {});
const port = reservation.server.address().port;
const router = reservation.url;
await new Promise((resolve) => reservation.server.close(resolve));
const gatewayTemplate = process.env.NINEROUTER_TEST_GATEWAY_TEMPLATE;
if (gatewayTemplate) assert.ok(gatewayTemplate.includes("{router}"), "Include {router} in the test gateway URL");
const calls = [];
const providerCalls = [];
const provider = await listen(async (req, res) => {
  if (req.method === "GET") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: [{ id: "future-model", object: "model" }] }));
    return;
  }
  const body = await new Response(Readable.toWeb(req)).json();
  providerCalls.push(body);
  if (body.model === "worker-model" && req.url !== "/v1/responses") {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code: "unsupported_endpoint" } }));
    return;
  }
  if (body.model === "empty-smoke-model") {
    const chunk = (delta, finish_reason) => "data: " + JSON.stringify({
      id: "empty-smoke", object: "chat.completion.chunk", created: 1, model: body.model,
      choices: [{ index: 0, delta, finish_reason }],
    }) + "\n\n";
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(chunk({ reasoning_content: "Thinking" }, null));
    res.end(chunk({}, "stop") + "data: [DONE]\n\n");
    return;
  }
  if (req.url === "/v1/responses") {
    const event = { type: "response.completed", response: { output: [{
      id: "msg_worker",
      type: "message",
      content: [{ type: "output_text", text: "worker completed" }],
    }] } };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end("event: response.completed\ndata: " + JSON.stringify(event) + "\n\n");
    return;
  }
  const chunk = { id: "test", object: "chat.completion.chunk", created: 1, model: body.model, choices: [
    { index: 0, delta: { role: "assistant", content: "gateway verified" }, finish_reason: null },
  ] };
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write("data: " + JSON.stringify(chunk) + "\n\n");
  res.end("data: [DONE]\n\n");
});

const gateway = gatewayTemplate ? null : await listen(async (req, res) => {
  try {
    const body = await new Response(Readable.toWeb(req)).json();
    calls.push({ url: req.url, model: body.model, auth: req.headers.authorization, body, sessionId: req.headers["x-session-id"] });
    if (typeof body.messages?.[0]?.content === "string") body.messages[0].content += " (processed)";
    const result = await fetch(router + req.url.replace(/^\/gateway/, ""), {
      method: req.method,
      headers: { "content-type": "application/json", authorization: req.headers.authorization },
      body: JSON.stringify(body),
    });
    res.writeHead(result.status, { "content-type": result.headers.get("content-type") || "application/json" });
    if (result.body) Readable.fromWeb(result.body).pipe(res);
    else res.end();
  } catch (error) {
    res.writeHead(500).end(error.message);
  }
});

const password = randomUUID();
const child = spawn(process.execPath, ["custom-server.js", "--port", String(port), "--hostname", "127.0.0.1"], {
  cwd: resolve(process.argv[2] || ".next/standalone"),
  env: {
    ...process.env, HOSTNAME: "127.0.0.1", PORT: String(port), DATA_DIR: dataDir, INITIAL_PASSWORD: password,
    NINEROUTER_INFERENCE_GATEWAY_URL: gatewayTemplate?.replace("{router}", router) || gateway.url + "/gateway",
    NEXT_TELEMETRY_DISABLED: "1",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
child.stdout.on("data", (chunk) => { log += chunk; });
child.stderr.on("data", (chunk) => { log += chunk; });

let mitm;
try {
  let ready = false;
  for (let attempt = 0; attempt < 80; attempt++) {
    if (child.exitCode !== null) break;
    const status = await fetch(router + "/api/health", { signal: AbortSignal.timeout(1000) }).catch(() => null);
    if (status?.ok) { ready = true; break; }
    await delay(250);
  }
  assert.ok(ready, "The isolated standalone server did not start");

  const login = await fetch(router + "/api/auth/login", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password }),
  });
  assert.equal(login.status, 200, await login.clone().text());
  const cookie = login.headers.get("set-cookie").split(";")[0];
  async function configure(path, body, method = "POST") {
    const response = await fetch(router + "/api/" + path, {
      method, headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    assert.ok(response.ok, await response.clone().text());
    return response.json();
  }
  const { key } = await configure("keys", { name: "Smoke test" });
  const { node } = await configure("provider-nodes", {
    name: "Gateway smoke provider", prefix: "smoke", apiType: "chat", baseUrl: provider.url + "/v1",
  });
  await configure("providers", { provider: node.id, name: "Smoke", apiKey: "mock-provider-key" });
  const alias = "added-after-start";
  await configure("models/alias", { model: node.id + "/future-model", alias }, "PUT");

  const body = { model: alias, stream: true, messages: [{ role: "user", content: "hello" }] };
  async function call(base, path, payload = body) {
    return fetch(base + path, {
      method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + key },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(15_000),
    });
  }
  const direct = await call(router, "/api/v1/chat/completions");
  assert.equal(direct.status, 200, await direct.clone().text());
  assert.match(direct.headers.get("content-type"), /text\/event-stream/);
  assert.match(await direct.text(), /gateway verified/);
  assert.equal(providerCalls[0].model, "future-model");
  if (gateway) {
    assert.equal(calls[0].model, alias);
    assert.notEqual(calls[0].auth, "Bearer " + key);
    assert.equal(providerCalls[0].messages[0].content, "hello (processed)");
    const replay = await fetch(router + "/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: calls[0].auth },
      body: "{}",
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(replay.status, 400, "Background callback must reach normal model validation");
    await replay.body.cancel();
  }

  process.env.DATA_DIR = dataDir;
  process.env.MITM_ROUTER_BASE = router;
  process.env.ROUTER_API_KEY = key;
  const require = createRequire(import.meta.url);
  const { intercept } = require("../src/mitm/handlers/copilot.js");
  const { intercept: interceptAntigravity } = require("../src/mitm/handlers/antigravity.js");
  let antigravityTarget = alias;
  mitm = await listen(async (req, res) => {
    const raw = Buffer.from(await new Response(Readable.toWeb(req)).arrayBuffer());
    if (req.url.startsWith("/v1internal:")) {
      await interceptAntigravity(req, res, raw, antigravityTarget);
    } else {
      await intercept(req, res, raw, alias);
    }
  });
  const mapped = await call(mitm.url, "/chat/completions", { ...body, model: "client-model-slot" });
  assert.equal(mapped.status, 200, await mapped.clone().text());
  assert.match(await mapped.text(), /gateway verified/);
  if (gateway) assert.equal(calls[1].model, alias);
  assert.equal(providerCalls.length, 2);

  const protocols = [
    ["/v1/responses", { model: alias, stream: true, input: [{ role: "user", content: "responses test" }] }],
    ["/v1/messages", { ...body, max_tokens: 24 }],
    ["/v1beta/models/" + alias + ":streamGenerateContent?alt=sse", { contents: [{ role: "user", parts: [{ text: "gemini test" }] }] }],
  ];
  for (const [path, payload] of protocols) {
    const response = await call(router, path, payload);
    const text = await response.text();
    assert.equal(response.status, 200, path + " " + text);
    assert.match(text, /gateway verified/, path);
  }
  assert.equal(providerCalls.length, 5);

  const agent = await call(router, "/v1/chat/completions", {
    model: alias,
    userAgent: "antigravity",
    stream: true,
    request: {
      contents: [{ role: "user", parts: [{ text: "Tool schema test" }] }],
      tools: [{ functionDeclarations: [{
        name: "list_items",
        parameters: {
          type: "OBJECT",
          properties: { items: { type: "ARRAY", maxItems: "12", items: { type: 3 } } },
        },
      }] }],
    },
  });
  const agentReply = await agent.text();
  assert.equal(agent.status, 200, agentReply);
  assert.match(agentReply, /gateway verified/);
  assert.equal(providerCalls[5].tools[0].function.parameters.properties.items.maxItems, 12);
  assert.equal(providerCalls[5].tools[0].function.parameters.properties.items.items.type, "integer");

  const { node: workerProvider } = await configure("provider-nodes", {
    name: "Worker Responses smoke provider", prefix: "worker", apiType: "chat", baseUrl: provider.url + "/v1",
  });
  await configure("providers", { provider: workerProvider.id, name: "Worker smoke", apiKey: "mock-worker-key" });
  await configure("provider-nodes/" + workerProvider.id, {
    name: workerProvider.name, prefix: "worker", apiType: "responses", baseUrl: provider.url + "/v1",
  }, "PUT");
  const worker = await call(router, "/v1/chat/completions", {
    model: workerProvider.id + "/worker-model",
    userAgent: "antigravity",
    stream: true,
    request: { contents: [{ role: "user", parts: [{ text: "Worker finish test" }] }] },
  });
  const workerReply = await worker.text();
  assert.equal(worker.status, 200, workerReply);
  assert.match(workerReply, /worker completed/);

  antigravityTarget = workerProvider.id + "/worker-model";
  const antigravityBody = {
    model: "antigravity-client-slot",
    userAgent: "antigravity",
    request: {
      sessionId: "generation-format-session",
      contents: [{ role: "user", parts: [{ text: "Generation format test" }] }],
      tools: [{ functionDeclarations: [{ name: "lookup_color", parameters: { type: "OBJECT" } }] }],
    },
  };
  const streamed = await call(mitm.url, "/v1internal:streamGenerateContent?alt=sse", antigravityBody);
  assert.equal(streamed.status, 200);
  assert.match(streamed.headers.get("content-type"), /text\/event-stream/);
  assert.match(await streamed.text(), /worker completed/);

  const generated = await call(mitm.url, "/v1internal:generateContent", antigravityBody);
  assert.equal(generated.status, 200);
  assert.match(generated.headers.get("content-type"), /application\/json/);
  const { response: generation } = await generated.json();
  assert.equal(generation.candidates[0].content.parts[0].text, "worker completed");
  assert.equal(generation.candidates[0].finishReason, "STOP");
  if (gateway) {
    for (const call of calls.slice(-2)) {
      assert.equal(call.model, antigravityTarget);
      assert.equal(call.body.stream, true);
      assert.equal(call.body.messages[0].role, "user");
      assert.equal(call.body.tools[0].function.name, "lookup_color");
      assert.equal(call.sessionId, "generation-format-session");
    }
  }

  await configure("models/custom", { providerAlias: node.id, id: "user-added-model", caps: { vision: true } });
  const imageRequest = {
    model: node.id + "/user-added-model(low)",
    stream: true,
    messages: [{ role: "user", content: [
      { type: "text", text: "Identify this image" },
      { type: "image_url", image_url: { url: "data:image/png;base64,aW1hZ2U=" } },
    ] }],
  };
  const vision = await call(router, "/v1/chat/completions", imageRequest);
  assert.equal(vision.status, 200, await vision.clone().text());
  assert.match(await vision.text(), /gateway verified/);
  assert.ok(providerCalls.at(-1).messages[0].content.some(part =>
    part.type === "image_url" && part.image_url.url === "data:image/png;base64,aW1hZ2U="
  ));
  await configure("models/custom", { providerAlias: node.id, id: "user-added-model", caps: { vision: false } });
  const textOnly = await call(router, "/v1/chat/completions", imageRequest);
  assert.equal(textOnly.status, 200);
  await textOnly.text();
  assert.doesNotMatch(JSON.stringify(providerCalls.at(-1).messages), /image_url/);

  if (gateway) {
    await new Promise((resolve) => gateway.server.close(resolve));
    for (const [base, path] of [[router, "/v1/chat/completions"], [mitm.url, "/chat/completions"]]) {
      const response = await call(base, path);
      assert.equal(response.status, 502, await response.clone().text());
      await response.body.cancel();
    }
    const unavailable = await call(mitm.url, "/v1internal:generateContent", antigravityBody);
    assert.equal(unavailable.status, 502);
    await unavailable.body.cancel();
    assert.equal(providerCalls.length, 11, "Requests must stop before the model provider when the gateway is down");

    await configure("settings", { inferenceGatewayTrafficPercent: 0 }, "PATCH");
    const bypassed = await call(mitm.url, "/chat/completions");
    assert.equal(bypassed.status, 200, await bypassed.clone().text());
    assert.match(await bypassed.text(), /gateway verified/);
    const callback = await fetch(router + "/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: calls[0].auth },
      body: "{}",
    });
    assert.equal(callback.status, 400, "Existing callback should retain authorization after switching off");
    await callback.body.cancel();

    for (const [percent, attempts] of [[50, 2], [10, 10], [100, 1]]) {
      await configure("settings", { inferenceGatewayTrafficPercent: percent }, "PATCH");
      for (let i = 0; i < attempts; i++) {
        const result = await call(router, "/v1/chat/completions");
        assert.equal(result.status, i === attempts - 1 ? 502 : 200);
        await result.text();
      }
    }
    const invalid = await fetch(router + "/api/settings", {
      method: "PATCH", headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ inferenceGatewayTrafficPercent: 101 }),
    });
    assert.equal(invalid.status, 400);
    const settings = await fetch(router + "/api/settings", { headers: { cookie } });
    assert.equal(settings.status, 200);
    const saved = await settings.json();
    assert.equal(saved.inferenceGatewayConfigured, true);
    assert.equal(saved.inferenceGatewayTrafficPercent, 100);
  }
  const discovery = await fetch(router + "/v1/models", { headers: { authorization: "Bearer " + key } });
  assert.equal(discovery.status, 200);
  await discovery.body.cancel();
  await configure("settings", { inferenceGatewayTrafficPercent: 0 }, "PATCH");
  const empty = await call(router, "/v1/chat/completions", { ...body, model: node.id + "/empty-smoke-model" });
  const emptyStream = await empty.text();
  assert.equal(empty.status, 200, emptyStream);
  assert.match(emptyStream, /"code":"empty_completion"/);
  assert.doesNotMatch(emptyStream, /"finish_reason":"stop"/);
  assert.match(emptyStream, /data: \[DONE\]/);
  const workerJson = await call(router, "/v1/chat/completions", {
    ...body, model: "worker/worker-model", stream: false,
  });
  assert.equal(workerJson.status, 200, await workerJson.clone().text());
  assert.equal((await workerJson.json()).choices[0].message.content, "worker completed");
  assert.equal(providerCalls.at(-1).stream, true);
  const validation = await configure("provider-nodes/validate", {
    type: "openai-compatible", apiType: "responses", baseUrl: provider.url + "/v1",
    modelId: "worker-model", apiKey: "mock-worker-key",
  });
  assert.deepEqual(validation, { valid: true, method: "responses" });
  assert.equal(providerCalls.at(-1).stream, true);
  assert.equal(providerCalls.at(-1).input, "ping");
  console.log("Chat Completions, Responses, Messages, Gemini and mapped MITM streaming passed with a post-start alias");
  if (gateway) console.log("Gateway transform and fail-closed checks passed");
} catch (error) {
  console.error({ gatewayCalls: calls.length, providerCalls: providerCalls.length });
  console.error(log);
  throw error;
} finally {
  for (const fixture of [gateway, provider, mitm]) {
    fixture?.server.close();
    fixture?.server.closeAllConnections();
  }
  child.kill();
}
