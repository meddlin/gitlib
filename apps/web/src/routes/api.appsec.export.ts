import { createFileRoute } from "@tanstack/react-router";

// Appsec export downloads (E7 step 5): SBOMs (CycloneDX, SPDX), findings (SARIF, JSON, CSV) and triage (OpenVEX). A
// plain HTTP route, so a link can download the file. With appsec off it answers 404. See api.chat.ts for why `server`
// is written out here.
export const Route = createFileRoute("/api/appsec/export")({
  server: {
    handlers: {
      GET: async ({ request }: { request: Request }): Promise<Response> => {
        const { handleAppsecExport } = await import("../server/appsec-exports.server");
        return handleAppsecExport(request);
      },
    },
  },
});
