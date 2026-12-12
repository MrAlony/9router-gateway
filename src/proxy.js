import { proxy as dashboardProxy, isAuthenticated, isLocalRequest } from "./dashboardGuard";
import { NextResponse } from "next/server";
import { getSettings } from "@/lib/localDb";
import { createGatewayTrafficSelector } from "./lib/network/gatewayTraffic.mjs";
import { forwardThroughGateway, inferencePath, takeGatewayReturn } from "./lib/network/inferenceGateway.mjs";
import { FORMATS } from "../open-sse/translator/formats.js";
import { translateRequest } from "../open-sse/translator/index.js";
import { createSSETransformStreamWithLogger } from "../open-sse/utils/stream.js";
import {
  sessionFromRequest,
  isAccountProxyPath,
  isMimoTakeoverPath,
  takeoverUpstreamPath,
  proxyAccountRequest,
  runTakeover,
  attachSessionCookie,
  originOf,
} from "./lib/mimoLoginSession";

function adaptAntigravityChat(body) {
  if (body?.userAgent !== "antigravity" || !Array.isArray(body.request?.contents) ||
      typeof body.model !== "string" || body.stream === false) return null;
  const sessionId = body.request.sessionId;
  return {
    body: translateRequest(FORMATS.ANTIGRAVITY, FORMATS.OPENAI, body.model, body, true),
    sessionId: typeof sessionId === "string" && /^[\x21-\x7e]{1,256}$/.test(sessionId) ? sessionId : null,
    responseStream: () => createSSETransformStreamWithLogger(FORMATS.OPENAI, FORMATS.ANTIGRAVITY),
  };
}

const selectGateway = createGatewayTrafficSelector();

export default async function proxy(request) {
  const gateway = process.env.NINEROUTER_INFERENCE_GATEWAY_URL?.trim();
  if (gateway) {
    if (request.method === "POST" && request.nextUrl.pathname === "/api/translator/send" &&
        (await getSettings()).inferenceGatewayTrafficPercent !== 0) {
      return Response.json({ error: "Use the inference API to send requests through the configured gateway" }, { status: 503 });
    }
    const path = inferencePath(request.nextUrl.pathname, request.method);
    if (path) {
      const returned = isLocalRequest(request) && takeGatewayReturn(request);
      if (returned) return NextResponse.next({ request: { headers: returned } });
      if (request.headers.get("authorization")?.startsWith("Bearer 9rg-") ||
          request.headers.get("x-api-key")?.startsWith("9rg-") ||
          request.headers.get("x-goog-api-key")?.startsWith("9rg-")) {
        return Response.json({ error: "Invalid inference gateway return" }, { status: 401 });
      }
      const auth = await dashboardProxy(request);
      if (!auth.headers.has("x-middleware-next")) return auth;
      const { inferenceGatewayTrafficPercent } = await getSettings();
      if (!selectGateway(inferenceGatewayTrafficPercent)) return auth;
      return forwardThroughGateway(request, path, gateway, fetch, adaptAntigravityChat);
    }
  }
  // Xiaomi account session-login proxy (src/lib/mimoLoginSession.js).
  // Session state (region + accumulated cookie jar) travels in the httpOnly
  // 9r_mimo_login cookie — route handlers and this proxy run in separate
  // bundles, so module-level maps are NOT shared. The cookie is only set by
  // the auth-gated login/start route, and the branch below ALSO requires a
  // valid dashboard session: a forged 9r_mimo_login cookie (client-controlled
  // header, unsigned payload) must never turn the app into an unauthenticated
  // forwarder. No URL-carried session — it would leak the jar via history/logs/Referer.
  const cookies = request.headers.get("cookie") || "";
  const hasSessionCookie = cookies.includes("9r_mimo_login=");
  const { pathname } = request.nextUrl;
  if (hasSessionCookie && !(await isAuthenticated(request))) {
    // Forged or stale session cookie without dashboard auth — drop it early.
    const res = await dashboardProxy(request);
    const headers = new Headers(res.headers);
    headers.append("Set-Cookie", "9r_mimo_login=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0");
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }
  if (!hasSessionCookie && /^\/(fe\/|pass)/.test(pathname) && !pathname.startsWith("/_next")) {
    // Anomaly: a login-flow XHR arrived without the session — the classic
    // cause of silent SPA "Something went wrong" 404s. Narrow to login paths
    // so unrelated unknown routes don't spam this.
    console.log(`${new Date().toISOString().slice(11,23)} [mimo-login] no-session ${pathname} (cookie header: ${cookies ? cookies.slice(0, 80) : "<none>"})`);
  }
  if (hasSessionCookie) {
    const sess = sessionFromRequest(request);
    if (sess) {
      const origin = originOf(request);
      try {
        if (isMimoTakeoverPath(pathname)) {
          const upstreamUrl = `${sess.upstreamBase}${takeoverUpstreamPath(pathname)}${request.nextUrl.search || ""}`;
          return attachSessionCookie(await runTakeover(sess, upstreamUrl, origin), sess);
        }
        if (isAccountProxyPath(pathname)) {
          return attachSessionCookie(await proxyAccountRequest(sess, request, origin), sess);
        }
      } catch (e) {
        console.log(`${new Date().toISOString().slice(11,23)} [mimo-login] proxy error:`, e?.message || e);
        return new Response("mimo login proxy error", { status: 502 });
      }
    } else {
      // Anomaly (should not happen in a healthy flow): cookie present but unparseable.
      console.log(`${new Date().toISOString().slice(11,23)} [mimo-login] session cookie undecodable — falling through (${pathname})`);
    }
  }

  // Cookie present but expired/invalid — clear it on the way past.
  if (hasSessionCookie) {
    const res = await dashboardProxy(request);
    const headers = new Headers(res.headers);
    headers.append("Set-Cookie", "9r_mimo_login=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0");
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }

  return dashboardProxy(request);
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon\\.ico).*)"],
};
