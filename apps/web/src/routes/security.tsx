import { createFileRoute, notFound } from "@tanstack/react-router";
import { WatchedRepos } from "#/components/watched-repos";
import { getAppsecSettings } from "#/server/appsec";

export const Route = createFileRoute("/security")({
  // With appsec off the page does not exist: it is the same not-found page as any address gitlib doesn't have. Asked
  // fresh on every load, so turning appsec off in Settings (which reloads the routes) takes this page away at once.
  loader: async () => {
    const appsec = await getAppsecSettings();
    if (!appsec.enabled) throw notFound();
    return appsec;
  },
  // No loader data means not found: keep the plain "Gitlib" title then, as for any unknown address.
  head: ({ loaderData }) => ({ meta: loaderData ? [{ title: "Security · Gitlib" }] : [] }),
  component: Security,
});

/** The watched list for now; what scans find comes with the appsec slices that scan repositories. */
function Security() {
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-6 px-4 py-8 sm:px-6">
      <header className="grid gap-2">
        <h1 className="text-2xl font-semibold tracking-tight">Security</h1>
        <p className="text-sm text-muted-foreground">Security scanning isn't built yet. This page will list what it finds across your repositories.</p>
      </header>
      <WatchedRepos />
    </div>
  );
}
