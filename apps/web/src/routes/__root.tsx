import { HeadContent, Outlet, Scripts, createRootRoute, useRouterState } from "@tanstack/react-router";
import { useState, type ReactNode } from "react";
import { ChatPanel } from "#/components/chat-panel";
import { NavBar } from "#/components/nav-bar";
import { useKeyboardInset } from "#/lib/use-keyboard-inset";
import { useServiceWorker } from "#/lib/use-service-worker";
import { THEME_COLORS, THEME_SCRIPT, useThemeSync } from "#/lib/themes";
import { cn } from "#/lib/utils";
import { getAiSettings } from "#/server/ai";
import { getAppsecSettings } from "#/server/appsec";
import appCss from "../styles.css?url";

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      // viewport-fit=cover lets the page reach the screen's edges on phones with rounded corners and a notch; the
      // layout keeps its content clear of them with env(safe-area-inset-*).
      { name: "viewport", content: "width=device-width, initial-scale=1, viewport-fit=cover" },
      { title: "Gitlib" },
      { name: "description", content: "Your Git repositories, projects and planning, in one place." },
      // Installable as an app (Add to Home Screen): see public/manifest.webmanifest.
      { name: "application-name", content: "Gitlib" },
      { name: "apple-mobile-web-app-title", content: "Gitlib" },
      { name: "mobile-web-app-capable", content: "yes" },
      { name: "apple-mobile-web-app-capable", content: "yes" },
      // "default" lets iOS draw the status bar itself, readable in light and dark schemes alike.
      { name: "apple-mobile-web-app-status-bar-style", content: "default" },
      // Issue numbers and dates are not phone numbers.
      { name: "format-detection", content: "telephone=no" },
      // theme-color is in RootDocument: head() keeps only one tag per name, and it needs one per colour scheme.
    ],
    links: [
      { rel: "stylesheet", href: appCss },
      { rel: "manifest", href: "/manifest.webmanifest" },
      { rel: "icon", href: "/favicon.svg", type: "image/svg+xml" },
      { rel: "icon", href: "/icons/icon-192.png", type: "image/png", sizes: "192x192" },
      { rel: "apple-touch-icon", href: "/icons/apple-touch-icon.png", sizes: "180x180" },
    ],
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
  useKeyboardInset();
  useServiceWorker();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  // The chat lives here, above the routes, so a conversation survives moving between pages.
  const [chatOpen, setChatOpen] = useState(false);
  const { ai, appsec } = Route.useLoaderData();
  const open = ai.enabled && chatOpen;
  if (STANDALONE_PATHS.includes(pathname)) return <Outlet />;
  return (
    // On wide screens the page makes room for the panel (28rem, as wide as it is) instead of hiding behind it. On a
    // phone it leaves room at the bottom for the tab bar and the home indicator under it.
    <div
      className={cn(
        "flex min-h-dvh flex-col transition-[padding] duration-200 max-sm:pb-[calc(var(--tab-bar-height)+env(safe-area-inset-bottom))]",
        open && "lg:pr-[28rem]",
      )}
    >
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
        {/* The browser chrome's colour until the page knows its scheme; syncThemeColor then follows the chosen one. */}
        <meta name="theme-color" content={THEME_COLORS.light} media="(prefers-color-scheme: light)" />
        <meta name="theme-color" content={THEME_COLORS.dark} media="(prefers-color-scheme: dark)" />
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
      </head>
      <body>
        {children}
        <Scripts />
      </body>
    </html>
  );
}
