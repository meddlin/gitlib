import { useEffect } from "react";

/**
 * Registers public/sw.js, which lets gitlib open as an installed app and shows a page of its own when the server
 * can't be reached. Production builds only: in development Vite serves unbundled modules that must never come from
 * a cache, so there any worker left over from a production run on the same address is removed instead. Browsers
 * allow service workers only on https:// and on localhost; anywhere else this does nothing.
 */
export function useServiceWorker(): void {
  useEffect(() => {
    if (!("serviceWorker" in navigator) || !window.isSecureContext) return;
    if (!import.meta.env.PROD) {
      void navigator.serviceWorker.getRegistrations().then((registrations) => {
        for (const registration of registrations) void registration.unregister();
      });
      return;
    }
    navigator.serviceWorker.register("/sw.js").catch((error: unknown) => {
      console.warn("Gitlib's service worker was not registered:", error instanceof Error ? error.message : error);
    });
  }, []);
}
