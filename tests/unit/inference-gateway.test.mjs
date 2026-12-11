import assert from "node:assert/strict";
import { test } from "node:test";
import { forwardThroughGateway, inferencePath, takeGatewayReturn } from "../../src/lib/network/inferenceGateway.mjs";

const gateway = "http://127.0.0.1:19000/gateway";
const path = "/v1/chat/completions";

function request(pathname, init) {
  const url = new URL(pathname, "http://127.0.0.1:20128");
  return Object.assign(new Request(url, init), { nextUrl: url });
}

test("covers inference namespaces and aliases while leaving model discovery available", () => {
  for (const [input, output] of [
    ["/v1/chat/completions", path],
    ["/api/v1/chat/completions", path],
    ["/v1/v1/chat/completions", path],
    ["/codex/something", "/v1/responses"],
    ["/responses", "/v1/responses"],
    ["/systemone", "/v1/systemone"],
    ["/api/v1beta/models/new-provider%2Fmodel:generateContent", "/v1beta/models/new-provider%2Fmodel:generateContent"],
    ["/v1/images/generations", "/v1/images/generations"],
    ["/v1/new-inference-protocol", "/v1/new-inference-protocol"],
  ]) assert.equal(inferencePath(input, "POST"), output);
  assert.equal(inferencePath("/v1/models", "GET"), null);
  assert.equal(inferencePath("/v1beta/models/foo", "GET"), null);
  assert.equal(inferencePath("/v1/videos/id", "GET"), "/v1/videos/id");
  assert.equal(inferencePath(path, "OPTIONS"), null);
  assert.equal(inferencePath("/api/settings", "PATCH"), null);
});

test("passes a future alias and a stream while preserving original key only inside 9Router", async () => {
  const source = request(path + "?alt=sse&key=client-query-key", {
    method: "POST",
    headers: { authorization: "Bearer client-secret", cookie: "dashboard-secret", "content-type": "application/json" },
    body: JSON.stringify({ model: "future-provider/future-model", stream: true }),
  });
  const result = await forwardThroughGateway(source, path, gateway, async (url, init) => {
    assert.equal(url, gateway + path + "?alt=sse");
    assert.notEqual(init.headers.get("authorization"), "Bearer client-secret");
    assert.equal(init.headers.get("cookie"), null);
    assert.equal((await new Response(init.body).json()).model, "future-provider/future-model");
    const callback = request(path, { method: "POST", headers: init.headers });
    assert.equal(takeGatewayReturn(request("/v1/messages", { method: "POST", headers: init.headers })), null);
    const returned = takeGatewayReturn(callback);
    assert.equal(returned.get("authorization"), "Bearer client-secret");
    assert.equal(returned.get("x-goog-api-key"), "client-query-key");
    assert.equal(takeGatewayReturn(callback).get("authorization"), "Bearer client-secret");
    return new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
  });
  assert.equal(result.headers.get("content-type"), "text/event-stream");
  assert.equal(await result.text(), "data: [DONE]\n\n");
});

test("accepts bounded background callbacks after the primary response", async () => {
  let headers;
  const result = await forwardThroughGateway(request(path, {
    method: "POST", headers: { authorization: "original-key" },
  }), path, gateway, async (_, init) => {
    headers = init.headers;
    assert.ok(takeGatewayReturn(request(path, { method: "POST", headers })));
    return new Response("primary");
  });
  assert.equal(await result.text(), "primary");
  assert.equal(takeGatewayReturn(request("/v1/messages", { method: "POST", headers })), null);
  for (let i = 0; i < 63; i++) {
    assert.equal(takeGatewayReturn(request(path, { method: "POST", headers })).get("authorization"), "original-key");
  }
  assert.equal(takeGatewayReturn(request(path, { method: "POST", headers })), null);
});

test("concurrent requests restore only their own authentication", async () => {
  const keys = ["first-key", "second-key"];
  await Promise.all(keys.map(async (key) => {
    const result = await forwardThroughGateway(
      request(path, { method: "POST", headers: { authorization: key } }), path, gateway,
      async (_, init) => {
        await new Promise((resolve) => setImmediate(resolve));
        const returned = takeGatewayReturn(request(path, { method: "POST", headers: init.headers }));
        assert.equal(returned.get("authorization"), key);
        return new Response();
      },
    );
    assert.equal(result.status, 200);
  }));
});

test("rejects overload while streams are open and releases a cancelled slot", async () => {
  const send = () => forwardThroughGateway(request(path, { method: "POST" }), path, gateway, async (_, init) => {
    assert.ok(takeGatewayReturn(request(path, { method: "POST", headers: init.headers })));
    return new Response(new ReadableStream());
  });
  const count = Number(process.env.NINEROUTER_GATEWAY_MAX_CONCURRENT) || 16;
  const streams = await Promise.all(Array.from({ length: count }, send));
  try {
    assert.ok(streams.every(response => response.status === 200));
    const busy = await send();
    assert.equal(busy.status, 503);
    assert.equal(busy.headers.get("retry-after"), "3");
    await streams.pop().body.cancel();
    const recovered = await send();
    assert.equal(recovered.status, 200);
    await recovered.body.cancel();
  } finally {
    await Promise.all(streams.map(response => response.body.cancel()));
  }
});

test("fails closed on unavailable, misconfigured or short-circuiting gateways", async () => {
  const send = (base, mock) => forwardThroughGateway(request(path, { method: "POST" }), path, base, mock);
  assert.equal((await send(gateway, () => { throw new Error("offline"); })).status, 502);
  assert.equal((await send(gateway, () => new Response("unexpected success"))).status, 502);
  assert.equal((await send(gateway, () => new Response("unsupported", { status: 415 }))).status, 415);
  assert.equal((await send("https://example.test", () => assert.fail("External gateway"))).status, 503);
  assert.equal((await send("http://127.0.0.1:20128", () => assert.fail("Router as its own gateway"))).status, 503);
});
