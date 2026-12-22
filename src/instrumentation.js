export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { initConsoleLogCapture } = await import("@/lib/consoleLogBuffer");
    initConsoleLogCapture();
    if (!["phase-production-build", "phase-export", "phase-static"].includes(process.env.NEXT_PHASE)) {
      if (process.env.NODE_ENV === "production") {
        const { default: { validateDashboardStartup } } = await import("../startup-config.cjs");
        const host = process.env.PROXYROUTE_BIND_HOST ||
          (process.env.__NEXT_PRIVATE_STANDALONE_CONFIG ? process.env.HOSTNAME : undefined);
        try {
          validateDashboardStartup(host, process.env.JWT_SECRET);
        } catch (error) {
          const { writeSync } = await import("node:fs");
          try { writeSync(2, `[startup] Fatal configuration error: ${error.message} Exiting (1)\n`); }
          finally { process.exit(1); }
        }
      }
      const { initDb } = await import("@/lib/db/index.js");
      try {
        await initDb(); // Run retention before serving, even when the gateway is idle.
      } catch (error) {
        const { FATAL_DB_STARTUP } = await import("@/lib/db/fatalStartupError.js");
        if (process.env.NODE_ENV === "production" && error?.code === FATAL_DB_STARTUP) {
          // Flush the redacted diagnostic to the service journal before exiting.
          const { writeSync } = await import("node:fs");
          const { redactLogValue } = await import("@/lib/observability/logPrivacy.js");
          try { writeSync(2, `[startup] Fatal database error: ${redactLogValue(error.message)}; exiting (1)\n`); }
          finally { process.exit(1); }
        }
        throw error;
      }
      const { ensureInitialPassword, usesDefaultPassword } = await import("@/lib/auth/dashboardPassword");
      const initial = await ensureInitialPassword();
      if (process.env.PROXYROUTE_PUBLIC_HOST) {
        const { default: { publicPolicyError } } = await import("../public-ingress.cjs");
        const problem = !process.env.PROXYROUTE_BIND_HOST || !process.env.PROXYROUTE_PEER_TOKEN
          ? "Start public API mode with custom-server.js."
          : publicPolicyError(initial) || (await usesDefaultPassword(initial) && "Complete local password setup first.");
        if (problem) {
          const { writeSync } = await import("node:fs");
          writeSync(2, `[startup] Public API refused: ${problem} Remove PROXYROUTE_PUBLIC_HOST to repair locally.\n`);
          process.exit(1);
        }
      }
      const { ensurePublicPolicy } = await import("@/lib/db/repos/settingsRepo.js");
      const publicPolicy = await ensurePublicPolicy();
      if (process.env.PROXYROUTE_PUBLIC_HOST) {
        const { default: { activate, missingProtections } } = await import("../public-ingress.cjs");
        activate(publicPolicy);
        const missing = missingProtections(publicPolicy, process.env);
        if (missing.length) console.warn(`[startup] Public API limits are off: ${missing.join(", ")}. Review Profile > Security > Public API.`);
      }
      const { finishUpgradeHandoff } = await import("@/lib/db/upgradeHandoff.js");
      await finishUpgradeHandoff(async () => {
        const { startNotifications } = await import("@/lib/notifications/scheduler");
        startNotifications();
        const { startModelDiscovery } = await import("@/lib/modelDiscovery/sync.js");
        startModelDiscovery();
        // Started here, not from the dashboard layout: credits must not expire on an API-only server.
        const { getSettings } = await import("@/lib/db/index.js");
        const { hasAnyAutoUseEnabled } = await import("@/shared/services/resetCreditAutoUseConfig");
        const settings = await getSettings();
        if (hasAnyAutoUseEnabled(settings)) {
          await import("@/lib/network/initOutboundProxy");
          const { configureResetCreditAutoUse } = await import("@/shared/services/resetCreditAutoUse");
          // First tick after a minute, once outbound proxy settings are applied.
          configureResetCreditAutoUse(settings, { immediate: false });
        }
      });
    }

    // Server-only: lets capabilities.js read the synced catalog without pulling
    // node:fs into the dashboard's browser bundle.
    const { installCatalogSource } = await import("open-sse/providers/catalogOverride.js");
    await installCatalogSource();

    const { startModelCatalogSync } = await import("@/lib/modelCatalog/sync.js");
    startModelCatalogSync();
  }
}
