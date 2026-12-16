import { createFileRoute, notFound } from "@tanstack/react-router";
import { CveExposureSearch } from "#/components/cve-exposure";
import { SecuritySubnav } from "#/components/security-subnav";
import { getAppsecSettings } from "#/server/appsec";

export const Route = createFileRoute("/security_/cve")({
  validateSearch: (search: Record<string, unknown>): { id?: string } => {
    const id = typeof search.id === "string" ? search.id.trim().slice(0, 100) : "";
    return id === "" ? {} : { id };
  },
  // With appsec off the page does not exist, as for the Security page.
  loader: async () => {
    const appsec = await getAppsecSettings();
    if (!appsec.enabled) throw notFound();
    return appsec;
  },
  head: ({ loaderData }) => ({ meta: loaderData ? [{ title: "CVE search · Security · Gitlib" }] : [] }),
  component: CveSearch,
});

/** Question 1: which watched repositories, at which commits and refs, include a package affected by a vulnerability, and since when. */
function CveSearch() {
  const { id } = Route.useSearch();
  return (
    <div className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-6 px-4 py-8 sm:px-6">
      <header className="grid gap-2">
        <SecuritySubnav />
        <h1 className="text-2xl font-semibold tracking-tight">CVE search</h1>
        <p className="text-sm text-muted-foreground">Which of your watched repositories, at which commits and refs, include a package affected by a vulnerability, and since when.</p>
      </header>
      <CveExposureSearch id={id} />
    </div>
  );
}
