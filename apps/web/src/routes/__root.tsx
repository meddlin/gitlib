import { HeadContent, Outlet, Scripts, createRootRoute, useRouterState } from "@tanstack/react-router";
import { useState, type ReactNode } from "react";
import { ChatPanel } from "#/components/chat-panel";
import { NavBar } from "#/components/nav-bar";
import { THEME_SCRIPT, useThemeSync } from "#/lib/themes";
import { cn } from "#/lib/utils";
import { getAiSettings } from "#/server/ai";
import { getAppsecSettings } from "#/server/appsec";
import appCss from "../styles.css?url";

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { title: "Gitlib" },
    ],
    links: [{ rel: "stylesheet", href: appCss }],
  }),
  // The main switches decide what exists: AI the Ask button and panel, appsec the Security entries. Loaded here so
  // every page has them, and reloaded on navigation and after the Settings page saves one (router.invalidate), so a
  // change shows without a restart.
  loader: async () => {
    const [ai, appsec] = await Promise.all([getAiSettings(), getAppsecSettings()]);
    return { ai, appsec };
  },
  shellComponent: RootDocument,
  component: RootComponent,
});

/** Pages that stand apart from the rest of gitlib: they bring their own header and get no nav bar or chat. */
const STANDALONE_PATHS = ["/github-usage"];

function RootComponent() {
  useThemeSync();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  // The chat lives here, above the routes, so a conversation survives moving between pages.
  const [chatOpen, setChatOpen] = useState(false);
  const { ai, appsec } = Route.useLoaderData();
  const open = ai.enabled && chatOpen;
  if (STANDALONE_PATHS.includes(pathname)) return <Outlet />;
  return (
    // On wide screens the page makes room for the panel (28rem, as wide as it is) instead of hiding behind it.
    <div className={cn("flex min-h-screen flex-col transition-[padding] duration-200", open && "lg:pr-[28rem]")}>
      <NavBar chat={ai.enabled ? { open, onToggle: () => setChatOpen((value) => !value) } : null} security={appsec.enabled} />
      <Outlet />
      {ai.enabled ? <ChatPanel open={open} onOpenChange={setChatOpen} /> : null}
    </div>
  );
}

function RootDocument({ children }: { children: ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <HeadContent />
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
      </head>
      <body>
        {children}
        <Scripts />
      </body>
    </html>
  );
}
