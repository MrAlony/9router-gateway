export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { initConsoleLogCapture } = await import("@/lib/consoleLogBuffer");
    initConsoleLogCapture();

    // Server-only: lets capabilities.js read the synced catalog without pulling
    // node:fs into the dashboard's browser bundle.
    const { installCatalogSource } = await import("open-sse/providers/catalogOverride.js");
    await installCatalogSource();

    // Server-only: the caps a user declared for a custom model live in the
    // database; handed to capabilities.js the same way.
    const { installCustomCapsSource } = await import("open-sse/providers/customCapsOverride.js");
    await installCustomCapsSource();

    const { startModelCatalogSync } = await import("@/lib/modelCatalog/sync.js");
    startModelCatalogSync();

    // Start app services (MITM auto-resume, tunnel/tailscale resume, watchdog)
    // from the server startup hook. The dashboard layout's bootstrap is skipped
    // when all dashboard routes are served from the prerender cache, so relying
    // on it alone leaves MITM disabled after a relaunch in standalone builds.
    if (!global.__appBootstrapped) {
      global.__appBootstrapped = true;
      try {
        const { initializeApp } = await import("@/shared/services/initializeApp");
        initializeApp().catch((e) => console.error("[Bootstrap] init failed:", e?.message || e));
      } catch (e) {
        console.error("[Bootstrap] import failed:", e?.message || e);
      }
    }
  }
}
