import { createFileRoute, notFound } from "@tanstack/react-router";
import { ReleaseReports } from "#/components/release-report";
import { SecuritySubnav } from "#/components/security-subnav";
import { getAppsecSettings } from "#/server/appsec";

const text = (value: unknown, max: number): string | undefined => (typeof value === "string" && value.trim() !== "" ? value.slice(0, max) : undefined);

export const Route = createFileRoute("/security_/releases")({
  validateSearch: (search: Record<string, unknown>): { repo?: string; tag?: string } => {
    const repo = text(search.repo, 500);
    const tag = text(search.tag, 250);
    return { ...(repo ? { repo } : {}), ...(repo && tag ? { tag } : {}) };
  },
  // With appsec off the page does not exist, as for the Security page.
  loader: async () => {
    const appsec = await getAppsecSettings();
    if (!appsec.enabled) throw notFound();
    return appsec;
  },
  head: ({ loaderData }) => ({ meta: loaderData ? [{ title: "Release reports · Security · Gitlib" }] : [] }),
  component: Releases,
});

/** Question 3: for a release, what did we know when it shipped, and what do we know now? */
function Releases() {
  const { repo, tag } = Route.useSearch();
  return (
    <div className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-6 px-4 py-8 sm:px-6">
      <header className="grid gap-2">
        <SecuritySubnav />
        <h1 className="text-2xl font-semibold tracking-tight">Release reports</h1>
        <p className="text-sm text-muted-foreground">
          For a release: what gitlib knew when it shipped, what was publicly known then, what is known now, and what was learned since.
        </p>
      </header>
      <ReleaseReports repo={repo} tag={tag} />
    </div>
  );
}
