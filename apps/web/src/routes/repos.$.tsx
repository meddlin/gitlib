import { Link, createFileRoute, notFound, useLoaderData } from "@tanstack/react-router";
import { ArrowLeft, CircleDot, GitPullRequest, HeartPulse, Plus, ShieldCheck } from "lucide-react";
import { RepoCommunity } from "#/components/repo-community";
import { RepoIssues } from "#/components/repo-issues";
import { RepoNewIssue } from "#/components/repo-new-issue";
import { RepoPulls } from "#/components/repo-pulls";
import { RepoOverview } from "#/components/repo-overview";
import { useLibraryState } from "#/lib/library-state";
import { useMediaQuery } from "#/lib/use-media-query";
import { useRepoTabs } from "#/lib/repo-tabs";
import { cn } from "#/lib/utils";
import { TechBadge } from "#/components/tech-badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "#/components/ui/tabs";
import { getRepo } from "#/server/repos";

const TABS = ["overview", "issues", "pulls", "community", "security", "new-issue"] as const;
type RepoTab = (typeof TABS)[number];

/** Tailwind's `xl` breakpoint, where the page widens (`xl:max-w-6xl`) to fit the community column. */
const WIDE_QUERY = "(min-width: 80rem)";

export const Route = createFileRoute("/repos/$")({
  // The splat holds the repo's relativePath, which may contain slashes.
  loader: async ({ params }) => {
    const repo = await getRepo({ data: { relativePath: params._splat ?? "" } });
    if (!repo) throw notFound();
    return repo;
  },
  validateSearch: (search: Record<string, unknown>): { tab?: RepoTab } => ({
    tab: TABS.find((tab) => tab === search.tab && tab !== "overview"),
  }),
  head: ({ loaderData }) => ({ meta: [{ title: `${loaderData?.name ?? "Repository"} · Gitlib` }] }),
  notFoundComponent: RepoNotFound,
  component: RepoDetail,
});

function BackLink() {
  const library = useLibraryState();
  return (
    <Link
      to="/"
      search={library}
      className="inline-flex w-fit items-center gap-1 text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
    >
      <ArrowLeft className="size-3.5" aria-hidden /> Repositories
    </Link>
  );
}

function RepoNotFound() {
  return (
    <div className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-4 px-4 py-8 sm:px-6">
      <BackLink />
      <p className="border-y py-10 text-center text-sm text-muted-foreground">
        Gitlib doesn't know that repository. It may have moved or been removed; try a rescan.
      </p>
    </div>
  );
}

function RepoDetail() {
  const repo = Route.useLoaderData();
  const { tab: requestedTab = "overview" } = Route.useSearch();
  const navigate = Route.useNavigate();
  const [visibleTabs] = useRepoTabs();
  // The Security tab exists only while the appsec switch is on.
  const { appsec } = useLoaderData({ from: "__root__" });
  // Planning issues can't be filed against a linked worktree, so it has no New issue tab.
  const canPlan = !repo.isWorktree;
  // A link to a tab that has since been switched off in Settings (or that this repo lacks) lands on Overview.
  const shown =
    requestedTab === "new-issue"
      ? canPlan
      : requestedTab === "security"
        ? appsec.enabled
        : requestedTab === "overview" || visibleTabs[requestedTab];
  const tab = shown ? requestedTab : "overview";
  // With room for it, Overview shows the community profile beside the README. Mounted only then, since
  // loading the profile can ask GitHub for it; narrower windows keep it on the Community tab alone.
  const wide = useMediaQuery(WIDE_QUERY);
  const communityBeside = wide && visibleTabs.community;

  return (
    <div
      className={cn(
        "mx-auto flex w-full max-w-4xl flex-1 flex-col gap-5 px-4 py-8 sm:px-6",
        visibleTabs.community && "xl:max-w-6xl",
      )}
    >
      <BackLink />
      <header className="min-w-0">
        <h1 className="truncate text-2xl font-semibold tracking-tight">{repo.name}</h1>
        <p className="truncate font-mono text-xs text-muted-foreground" title={repo.absolutePath}>
          {repo.relativePath}
        </p>
        {repo.technologies.length > 0 ? (
          <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1">
            {repo.technologies.map((t) => (
              <TechBadge key={t.name} name={t.name} category={t.category} />
            ))}
          </div>
        ) : null}
      </header>

      <Tabs
        value={tab}
        onValueChange={(next) =>
          navigate({ search: { tab: TABS.find((t) => t === next && t !== "overview") }, replace: true })
        }
      >
        {/* Five or more tabs don't fit a phone's width, so the row scrolls sideways there instead of clipping. */}
        <TabsList
          aria-label="Repository sections"
          className="overflow-x-auto overflow-y-hidden [scrollbar-width:none] *:shrink-0 *:whitespace-nowrap"
        >
          <TabsTrigger value="overview">Overview</TabsTrigger>
          {visibleTabs.issues ? (
            <TabsTrigger value="issues">
              <CircleDot className="size-3.5" aria-hidden />
              Issues
            </TabsTrigger>
          ) : null}
          {visibleTabs.pulls ? (
            <TabsTrigger value="pulls">
              <GitPullRequest className="size-3.5" aria-hidden />
              Pull requests
            </TabsTrigger>
          ) : null}
          {visibleTabs.community ? (
            <TabsTrigger value="community">
              <HeartPulse className="size-3.5" aria-hidden />
              Community
            </TabsTrigger>
          ) : null}
          {appsec.enabled ? (
            <TabsTrigger value="security">
              <ShieldCheck className="size-3.5" aria-hidden />
              Security
            </TabsTrigger>
          ) : null}
          {canPlan ? (
            <TabsTrigger value="new-issue" className="ml-auto">
              <Plus className="size-3.5" aria-hidden />
              New issue
            </TabsTrigger>
          ) : null}
        </TabsList>
        <TabsContent value="overview">
          {communityBeside ? (
            <div className="grid grid-cols-[minmax(0,1fr)_24rem] items-start gap-8">
              <RepoOverview repo={repo} />
              <aside aria-label="Community profile" className="min-w-0 border-l pl-8">
                <h3 className="mb-1.5 text-xs font-medium tracking-wide text-muted-foreground uppercase">Community</h3>
                <RepoCommunity relativePath={repo.relativePath} canPlan={canPlan} />
              </aside>
            </div>
          ) : (
            <RepoOverview repo={repo} />
          )}
        </TabsContent>
        {visibleTabs.issues ? (
          <TabsContent value="issues">
            <RepoIssues relativePath={repo.relativePath} />
          </TabsContent>
        ) : null}
        {visibleTabs.pulls ? (
          <TabsContent value="pulls">
            <RepoPulls relativePath={repo.relativePath} />
          </TabsContent>
        ) : null}
        {visibleTabs.community ? (
          <TabsContent value="community">
            <RepoCommunity relativePath={repo.relativePath} canPlan={canPlan} />
          </TabsContent>
        ) : null}
        {appsec.enabled ? (
          <TabsContent value="security">
            <p className="py-6 text-sm text-muted-foreground">
              Security scanning isn't built yet. This tab will show what it finds in this repository.
            </p>
          </TabsContent>
        ) : null}
        {canPlan ? (
          <TabsContent value="new-issue">
            <RepoNewIssue relativePath={repo.relativePath} />
          </TabsContent>
        ) : null}
      </Tabs>
    </div>
  );
}
