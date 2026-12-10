import { createFileRoute } from "@tanstack/react-router";

// A plain HTTP route, not a server function, so the reply can stream and the browser can cancel it. The build finds
// `server` by its shape in this object literal and strips it from the browser bundle, so keep it written out here.
export const Route = createFileRoute("/api/chat")({
  // Start adds the `server` option to route types by augmenting @tanstack/router-core. If typecheck says `server` is
  // not a known property, `npm ls @tanstack/router-core` will show two copies: pin @tanstack/react-router in
  // apps/web/package.json to the exact version @tanstack/react-start depends on, so both share one router-core.
  server: {
    handlers: {
      POST: async ({ request }: { request: Request }): Promise<Response> => {
        const { handleChat } = await import("../server/chat.server");
        const { githubChatSource } = await import("../server/repo-snapshot.server");
        const { getApp } = await import("../server/gitlib.server");
        return handleChat(request, getApp(), githubChatSource);
      },
    },
  },
});
