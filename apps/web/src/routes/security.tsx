import { createFileRoute, notFound } from "@tanstack/react-router";
import { SecurityOverview } from "#/components/security-overview";
import { SecuritySubnav } from "#/components/security-subnav";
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

/** What scans found across the watched repositories, their coverage, and the watched list itself. */
function Security() {
  return (
    <div className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-8 px-4 py-8 sm:px-6">
      <header className="grid gap-2">
        <SecuritySubnav />
        <h1 className="text-2xl font-semibold tracking-tight">Security</h1>
        <p className="text-sm text-muted-foreground">
          Dependency, code and infrastructure issues in the repositories you watch, from an SBOM, a code scan and a configuration scan of each
          default-branch tip and tag (and an SBOM of each base image their Dockerfiles name), the secrets committed in their history, and what
          you decided about them.
        </p>
      </header>
      <SecurityOverview />
      <WatchedRepos />
    </div>
  );
}
