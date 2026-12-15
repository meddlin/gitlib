import { createFileRoute } from "@tanstack/react-router";

// Called once by `server.mjs` when the production server starts, so the schedule runs (and catches up on a slot missed
// while the server was down) and the notes get written without anyone opening a page. Starting twice does nothing.
// It also starts the appsec scan schedule, but only while appsec is on (with it off nothing appsec runs).
// See api.chat.ts for why `server` is written out here.
export const Route = createFileRoute("/api/dependabot/start")({
  server: {
    handlers: {
      POST: async (): Promise<Response> => {
        const { ensureBackground } = await import("../server/dependabot.server");
        ensureBackground();
        try {
          const { syncAppsecBackground } = await import("../server/appsec-scan.server");
          syncAppsecBackground();
        } catch (error) {
          // The Dependabot schedule is started either way; the Security pages start the scan schedule when opened.
          console.warn("Could not start the appsec scan schedule:", error instanceof Error ? error.message : error);
        }
        return new Response(null, { status: 204 });
      },
    },
  },
});
