import { randomUUID } from "node:crypto";

const pending = new Map();
let activeRequests = 0;
const configuredConcurrency = Number(process.env.NINEROUTER_GATEWAY_MAX_CONCURRENT);
const maxConcurrent = Number.isSafeInteger(configuredConcurrency) && configuredConcurrency > 0 ? configuredConcurrency : 16;
const callbackLifetimeMs = 600_000;
const maxCallbacksPerRequest = 64;
const gatewayHeaders = [
  "accept", "content-type", "content-encoding", "user-agent",
  "anthropic-version", "anthropic-beta", "openai-beta",
  "x-session-id", "session-id", "x-conversation-id",
];
const responseHeaders = [
  "content-type", "cache-control", "retry-after",
  "access-control-allow-origin", "access-control-expose-headers", "x-request-id",
];

export function inferencePath(pathname, method) {
  if (method === "OPTIONS" || method === "HEAD") return null;
  const path = pathname.replace(/^\/api(?=\/v1(?:beta)?(?:\/|$))/, "")
    .replace(/^\/v1\/v1(?=\/|$)/, "/v1");
  if (/^\/codex(?:\/|$)/.test(path) || path === "/responses") return "/v1/responses";
  if (path === "/systemone") return "/v1/systemone";
  if (!/^\/v1(?:beta)?(?:\/|$)/.test(path)) return null;
  if (method === "GET" && /^\/v1(?:beta)?(?:\/models(?:\/[^:]*)?)?\/?$/.test(path)) return null;
  return path;
}

function copyHeaders(source, names) {
  return new Headers(names.filter((name) => source.has(name)).map((name) => [name, source.get(name)]));
}

export function takeGatewayReturn(request) {
  const token = request.headers.get("authorization")?.match(/^Bearer (9rg-[a-f0-9-]+)$/)?.[1]
    || request.headers.get("x-api-key") || request.headers.get("x-goog-api-key");
  const turn = pending.get(token);
  if (!turn || Date.now() >= turn.expiresAt || turn.callbacks >= maxCallbacksPerRequest ||
      request.method !== turn.method || request.nextUrl.pathname !== turn.path) return null;
  turn.callbacks++;
  const headers = new Headers(turn.headers);
  const queryKey = new URLSearchParams(turn.search).get("key");
  if (queryKey && !headers.has("x-goog-api-key")) headers.set("x-goog-api-key", queryKey);
  for (const name of ["content-type", "content-encoding", "content-length", "transfer-encoding"]) {
    headers.delete(name);
    if (request.headers.has(name)) headers.set(name, request.headers.get(name));
  }
  return headers;
}

function gatewayError(message, status = 502) {
  return Response.json({ error: { message, type: "inference_gateway_error" } }, { status });
}

export async function forwardThroughGateway(request, path, base, send = fetch, adaptChat) {
  let target;
  try {
    target = new URL(base);
    if (target.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(target.hostname) ||
        target.username || target.password || target.search || target.hash ||
        (target.port || "80") === (process.env.PORT || request.nextUrl.port || "20128")) {
      throw new Error("Expected a separate loopback HTTP API gateway");
    }
    const query = new URLSearchParams(request.nextUrl.search);
    query.delete("key");
    target = target.href.replace(/\/+$/, "") + path + (query.size ? "?" + query : "");
  } catch {
    return gatewayError("Invalid NINEROUTER_INFERENCE_GATEWAY_URL", 503);
  }

  if (activeRequests >= maxConcurrent) {
    return Response.json({ error: { message: "Inference gateway is busy; retry shortly", type: "inference_gateway_busy" } },
      { status: 503, headers: { "Retry-After": "3" } });
  }
  activeRequests++;
  const token = "9rg-" + randomUUID();
  const turn = {
    method: request.method, path, search: request.nextUrl.search, headers: request.headers,
    callbacks: 0, expiresAt: Date.now() + callbackLifetimeMs,
  };
  pending.set(token, turn);
  // Sleev can replay or summarize after it has returned the main response.
  const expiry = setTimeout(() => pending.delete(token), callbackLifetimeMs);
  expiry.unref?.();
  const headers = copyHeaders(request.headers, gatewayHeaders);
  headers.set("authorization", "Bearer " + token);
  headers.set("x-api-key", token);
  headers.set("x-goog-api-key", token);
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), callbackLifetimeMs);
  timer.unref?.();
  let retainCallbacks = false;
  let streaming = false;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    clearTimeout(timer);
    activeRequests--;
  };
  try {
    const adapter = adaptChat && path === "/v1/chat/completions" && request.method === "POST" &&
      headers.get("content-type")?.includes("application/json") && !headers.has("content-encoding")
      ? await adaptChat(await request.clone().json().catch(() => null))
      : null;
    if (adapter?.sessionId && !headers.has("x-session-id")) {
      headers.set("x-session-id", adapter.sessionId);
    }
    const response = await send(target, {
      method: request.method,
      headers,
      body: adapter ? JSON.stringify(adapter.body) : request.body,
      duplex: "half",
      redirect: "error",
      signal: AbortSignal.any([request.signal, deadline.signal]),
      cache: "no-store",
    });
    if (response.ok && !turn.callbacks) {
      void response.body?.cancel().catch(() => {});
      return gatewayError("Inference gateway returned without calling 9Router");
    }
    const stream = adapter && response.ok && response.body &&
      response.headers.get("content-type")?.includes("text/event-stream")
      ? response.body.pipeThrough(adapter.responseStream())
      : response.body;
    const reader = stream?.getReader();
    const tracked = reader ? new ReadableStream({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (!done) {
            controller.enqueue(value);
            return;
          }
          controller.close();
        } catch (error) {
          controller.error(error);
        }
        release();
      },
      cancel(reason) {
        release();
        return reader.cancel(reason);
      },
    }) : null;
    const result = new Response(tracked, { status: response.status, headers: copyHeaders(response.headers, responseHeaders) });
    streaming = Boolean(tracked);
    retainCallbacks = response.ok && request.method === "POST";
    return result;
  } catch {
    if (deadline.signal.aborted) return gatewayError("Inference gateway timed out", 504);
    return gatewayError("Inference gateway request failed");
  } finally {
    if (!streaming) release();
    if (!retainCallbacks) {
      clearTimeout(expiry);
      pending.delete(token);
    }
  }
}
