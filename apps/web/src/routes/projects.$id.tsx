import { Link, createFileRoute, notFound, useRouter } from "@tanstack/react-router";
import { Archive, ArchiveRestore, ArrowLeft, CircleCheck, CircleDot, ExternalLink, Flag, Pencil, Plus, Trash2, X } from "lucide-react";
import { useState, type ReactNode } from "react";
import { AddReposDialog } from "#/components/add-repos-dialog";
import { DeleteProjectDialog } from "#/components/delete-project-dialog";
import { EpicList } from "#/components/epic-list";
import { IssueFormDialog } from "#/components/issue-form-dialog";
import { MilestoneCards } from "#/components/milestone-cards";
import { MilestoneFormDialog } from "#/components/milestone-form-dialog";
import { ProjectGitHubPreview } from "#/components/project-github-preview";
import { ProjectNameDialog } from "#/components/project-name-dialog";
import { ProjectStatusCard } from "#/components/project-status";
import { Badge } from "#/components/ui/badge";
import { Button } from "#/components/ui/button";
import { NativeSelect } from "#/components/ui/native-select";
import { SearchSelect } from "#/components/ui/search-select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "#/components/ui/tabs";
import { statusLabel } from "#/lib/issue-status";
import { setIssueEpic } from "#/server/epics";
import { setIssueMilestone } from "#/server/milestones";
import {
  addProjectRepos,
  getProjectDetail,
  removeProjectRemote,
  removeProjectRepo,
  setIssueProject,
  setProjectArchived,
  type ProjectDetail,
} from "#/server/projects";

const TABS = ["repositories", "issues", "epics", "github"] as const;
type ProjectTab = (typeof TABS)[number];

export const Route = createFileRoute("/projects/$id")({
  validateSearch: (search: Record<string, unknown>): { tab?: ProjectTab } => ({
    tab: TABS.find((tab) => tab === search.tab && tab !== "repositories"),
  }),
  loader: async ({ params }) => {
    const id = Number(params.id);
    const detail = Number.isInteger(id) && id > 0 ? await getProjectDetail({ data: { id } }) : null;
    if (!detail) throw notFound();
    return detail;
  },
  head: ({ loaderData }) => ({
    meta: [{ title: `${loaderData ? `${loaderData.name} · ` : ""}Projects · Gitlib` }],
  }),
  notFoundComponent: ProjectNotFound,
  component: ProjectDetailPage,
});

function BackLink() {
  return (
    <Link
      to="/projects"
      className="inline-flex w-fit items-center gap-1 text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
    >
      <ArrowLeft className="size-3.5" aria-hidden /> Projects
    </Link>
  );
}

function ProjectNotFound() {
  return (
    <div className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-4 px-4 py-8 sm:px-6">
      <BackLink />
      <p className="border-y py-10 text-center text-sm text-muted-foreground">Gitlib doesn't have that project.</p>
    </div>
  );
}

/**
 * Opens the new-issue form filed under this project. The project's own repos come first; any other repo can be
 * chosen too, and filing against it adds it to the project. After saving, the page shows the issues tab.
 */
function NewProjectIssue({ project, children }: { project: ProjectDetail; children: ReactNode }) {
  const navigate = Route.useNavigate();
  const inProject = project.repos
    .filter((repo) => repo.known && !repo.archived)
    .map(({ relativePath, name }) => ({ relativePath, name }));
  const milestones = project.milestones
    .filter((milestone) => !milestone.archived)
    .map(({ id, title }) => ({ id, title }));
  return (
    <IssueFormDialog
      mode="create"
      repos={inProject}
      otherRepos={project.availableRepos}
      otherReposLabel="Other repositories (added to the project)"
      defaultRepo={inProject.length === 1 ? inProject[0]!.relativePath : undefined}
      project={{ id: project.id, name: project.name, milestones }}
      limits={project.issueLimits}
      onSaved={() => void navigate({ search: { tab: "issues" }, replace: true })}
    >
      {children}
    </IssueFormDialog>
  );
}

function ProjectDetailPage() {
  const project = Route.useLoaderData();
  const navigate = Route.useNavigate();
  const { tab = "repositories" } = Route.useSearch();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run(action: () => Promise<unknown>, fallback: string) {
    setBusy(true);
    setError(null);
    try {
      await action();
      await router.invalidate();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : fallback);
    } finally {
      setBusy(false);
    }
  }

  const self = { id: project.id, name: project.name };
  const editable = !project.archived;
  const activeMilestones = project.milestones.filter((milestone) => !milestone.archived);
  const activeEpics = project.epics.filter((epic) => !epic.archived);
  const repoTotal = project.repos.length + project.remotes.length;
  const canAddRepos = project.availableRepos.length + project.availableRemotes.length > 0;
  // Issues are filed against a repository gitlib has scanned.
  const canFileIssues = editable && (project.repos.some((repo) => repo.known && !repo.archived) || project.availableRepos.length > 0);

  // Without milestones the issues are one plain list. With them, each milestone gets a heading so it is clear
  // which issues count toward which, and issues in none come last. Archived milestones keep their issues, so
  // they keep their groups too.
  const issueGroups =
    project.milestones.length === 0
      ? [{ key: "all", heading: null, issues: project.issues }]
      : [
          ...project.milestones.map((milestone) => ({
            key: String(milestone.id),
            heading: milestone.archived ? `${milestone.title} (archived)` : milestone.title,
            issues: project.issues.filter((issue) => issue.milestoneId === milestone.id),
          })),
          {
            key: "none",
            heading: "No milestone",
            issues: project.issues.filter((issue) => issue.milestoneId === null),
          },
        ].filter((group) => group.issues.length > 0);

  return (
    <div className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-6 px-4 py-8 sm:px-6">
      <BackLink />

      <header className="grid gap-3">
        <div className="flex items-start justify-between gap-3">
          <h1 className="flex min-w-0 flex-wrap items-center gap-2 text-2xl font-semibold tracking-tight break-words">
            {project.name}
            {project.archived ? <Badge variant="secondary">Archived</Badge> : null}
          </h1>
          {/* On a phone the three buttons keep their icons only, so the name keeps the width. */}
          <div className="flex shrink-0 items-center gap-2">
            <ProjectNameDialog mode="rename" project={self} nameLimit={project.nameLimit}>
              <Button variant="outline" className="max-sm:size-9 max-sm:px-0 max-sm:has-[>svg]:px-0 max-sm:pointer-coarse:size-10" aria-label="Rename">
                <Pencil aria-hidden /> <span className="max-sm:hidden">Rename</span>
              </Button>
            </ProjectNameDialog>
            <Button
              variant="outline"
              className="max-sm:size-9 max-sm:px-0 max-sm:has-[>svg]:px-0 max-sm:pointer-coarse:size-10"
              aria-label={project.archived ? "Restore" : "Archive"}
              disabled={busy}
              onClick={() =>
                void run(
                  () => setProjectArchived({ data: { id: project.id, archived: !project.archived } }),
                  project.archived ? "Could not restore the project." : "Could not archive the project.",
                )
              }
            >
              {project.archived ? (
                <>
                  <ArchiveRestore aria-hidden /> <span className="max-sm:hidden">Restore</span>
                </>
              ) : (
                <>
                  <Archive aria-hidden /> <span className="max-sm:hidden">Archive</span>
                </>
              )}
            </Button>
            <DeleteProjectDialog project={self} onDeleted={() => navigate({ to: "/projects" })}>
              <Button variant="outline" className="max-sm:size-9 max-sm:px-0 max-sm:has-[>svg]:px-0 max-sm:pointer-coarse:size-10" aria-label="Delete">
                <Trash2 aria-hidden /> <span className="max-sm:hidden">Delete</span>
              </Button>
            </DeleteProjectDialog>
          </div>
        </div>
        {editable ? (
          <div className="flex flex-wrap items-center gap-2 max-sm:*:flex-1">
            {canFileIssues ? (
              <NewProjectIssue project={project}>
                <Button>
                  <Plus aria-hidden /> New issue
                </Button>
              </NewProjectIssue>
            ) : null}
            <MilestoneFormDialog mode="create" projectId={project.id} limits={project.milestoneLimits}>
              <Button variant="outline">
                <Flag aria-hidden /> New milestone
              </Button>
            </MilestoneFormDialog>
          </div>
        ) : null}
      </header>

      <ProjectStatusCard issues={project.issues} milestones={project.milestones} />

      {project.archived ? (
        <p className="rounded-md border bg-muted/50 px-3 py-2 text-sm text-muted-foreground">
          This project is archived. It and its issues are hidden from the planning lists, and nothing new can be added
          to it. Restore it to work on it again.
        </p>
      ) : null}

      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}

      <MilestoneCards
        projectId={project.id}
        milestones={project.milestones}
        limits={project.milestoneLimits}
        readOnly={project.archived}
      />

      <Tabs
        value={tab}
        onValueChange={(next) =>
          void navigate({ search: { tab: TABS.find((t) => t === next && t !== "repositories") }, replace: true })
        }
      >
        <TabsList aria-label="Project sections">
          <TabsTrigger value="repositories">
            Repositories <span className="font-normal text-muted-foreground">{repoTotal}</span>
          </TabsTrigger>
          <TabsTrigger value="issues">
            <span className="sm:hidden">Issues</span>
            <span className="max-sm:hidden">Gitlib issues</span>
            <span className="font-normal text-muted-foreground">{project.issues.length}</span>
          </TabsTrigger>
          <TabsTrigger value="epics">
            Epics <span className="font-normal text-muted-foreground">{activeEpics.length}</span>
          </TabsTrigger>
          <TabsTrigger value="github">GitHub</TabsTrigger>
        </TabsList>

        <TabsContent value="repositories">
          <section aria-labelledby="project-repos" className="grid gap-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 id="project-repos" className="text-lg font-semibold">
                Repositories <span className="text-sm font-normal text-muted-foreground">{repoTotal}</span>
              </h2>
              {editable && canAddRepos ? (
                <AddReposDialog
                  projectId={project.id}
                  localRepos={project.availableRepos}
                  remoteRepos={project.availableRemotes}
                >
                  <Button variant="outline" disabled={busy}>
                    <Plus aria-hidden /> Add repositories
                  </Button>
                </AddReposDialog>
              ) : null}
            </div>
            {repoTotal === 0 ? (
              <p className="border-y py-6 text-center text-sm text-muted-foreground">
                No repositories in this project yet.
              </p>
            ) : (
              <ul className="divide-y border-y" data-testid="project-repo-list">
                {project.repos.map((repo) => (
                  <li key={repo.id} className="flex items-center gap-3 py-2.5">
                    <div className="min-w-0 flex-1">
                      {repo.known ? (
                        <Link
                          to="/repos/$"
                          params={{ _splat: repo.relativePath }}
                          className="font-mono text-sm outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          {repo.relativePath}
                        </Link>
                      ) : (
                        <span className="font-mono text-sm" title="Gitlib no longer finds this repository.">
                          {repo.relativePath} (not found)
                        </span>
                      )}
                      {repo.archived ? (
                        <span className="ml-2 text-xs text-muted-foreground" title="Its issues are hidden from the planning lists.">
                          archived
                        </span>
                      ) : null}
                    </div>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Remove ${repo.relativePath} from this project`}
                      disabled={busy}
                      onClick={() =>
                        void run(
                          () => removeProjectRepo({ data: { id: project.id, repoId: repo.id } }),
                          "Could not remove the repository.",
                        )
                      }
                    >
                      <X aria-hidden />
                    </Button>
                  </li>
                ))}
                {project.remotes.map((remote) => {
                  const host = remote.provider === "github" ? "GitHub" : "GitLab";
                  return (
                    <li key={`${remote.provider}:${remote.fullName}`} className="flex items-center gap-3 py-2.5">
                      <div className="min-w-0 flex-1">
                        {remote.clonedAs ? (
                          <Link
                            to="/repos/$"
                            params={{ _splat: remote.clonedAs }}
                            className="font-mono text-sm outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            {remote.fullName}
                          </Link>
                        ) : remote.url ? (
                          <a
                            href={remote.url}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 font-mono text-sm outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            {remote.fullName} <ExternalLink className="size-3" aria-label={`Open on ${host}`} />
                          </a>
                        ) : (
                          <span className="font-mono text-sm">{remote.fullName}</span>
                        )}
                        <p className="text-xs text-muted-foreground">
                          {host} · {remote.clonedAs ? `cloned as ${remote.clonedAs}` : "not cloned"}
                        </p>
                      </div>
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={`Remove ${remote.fullName} from this project`}
                        disabled={busy}
                        onClick={() =>
                          void run(
                            () =>
                              removeProjectRemote({
                                data: { id: project.id, provider: remote.provider, fullName: remote.fullName },
                              }),
                            "Could not remove the repository.",
                          )
                        }
                      >
                        <X aria-hidden />
                      </Button>
                    </li>
                  );
                })}
              </ul>
            )}
            {project.removedRepos.length > 0 ? (
              <div className="grid gap-1">
                <h3 className="text-sm font-medium text-muted-foreground">
                  Removed <span className="font-normal">{project.removedRepos.length}</span>
                </h3>
                <p className="text-xs text-muted-foreground">
                  Taken out of the project. Their issues stay filed under it; add a repo back to restore it.
                </p>
                <ul className="divide-y border-y" data-testid="project-removed-repo-list">
                  {project.removedRepos.map((repo) => (
                    <li key={repo.id} className="flex items-center gap-3 py-2">
                      <span className="min-w-0 flex-1 font-mono text-sm text-muted-foreground">
                        {repo.relativePath}
                        {repo.known ? "" : " (not found)"}
                        {repo.archived ? " · archived" : ""}
                      </span>
                      {editable && repo.known && !repo.archived ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          aria-label={`Add ${repo.relativePath} back to this project`}
                          disabled={busy}
                          onClick={() =>
                            void run(
                              () => addProjectRepos({ data: { id: project.id, repos: [repo.relativePath], remotes: [] } }),
                              "Could not add the repository back.",
                            )
                          }
                        >
                          <Plus aria-hidden /> Add back
                        </Button>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </section>
        </TabsContent>

        <TabsContent value="issues">
          <section aria-labelledby="project-issues" className="grid gap-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 id="project-issues" className="text-lg font-semibold">
                  Gitlib issues{" "}
                  <span className="text-sm font-normal text-muted-foreground">{project.issues.length}</span>
                </h2>
                <p className="text-sm text-muted-foreground">
                  Your own planning issues. They live in gitlib only and are never sent to GitHub.
                </p>
              </div>
              <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
                {canFileIssues ? (
                  <NewProjectIssue project={project}>
                    <Button variant="outline" disabled={busy} className="max-sm:flex-1">
                      <Plus aria-hidden /> New issue
                    </Button>
                  </NewProjectIssue>
                ) : null}
                {editable && project.unassignedIssues.length > 0 ? (
                  <SearchSelect
                    aria-label="Add a gitlib issue"
                    placeholder="Add a gitlib issue…"
                    searchPlaceholder="Search issues…"
                    emptyText="No matching issues."
                    disabled={busy}
                    options={project.unassignedIssues.map((issue) => ({
                      value: String(issue.id),
                      label: `${issue.repoName}#${issue.number} ${issue.title}`,
                    }))}
                    onSelect={(value) =>
                      void run(
                        () => setIssueProject({ data: { issueId: Number(value), projectId: project.id } }),
                        "Could not add the issue.",
                      )
                    }
                    className="max-sm:flex-1 sm:w-72"
                  />
                ) : null}
              </div>
            </div>
            {project.issues.length === 0 ? (
              <p className="border-y py-6 text-center text-sm text-muted-foreground">
                No gitlib issues in this project yet.
              </p>
            ) : (
              <div className="grid gap-4" data-testid="project-issue-list">
                {issueGroups.map((group) => (
                  <div key={group.key} className="grid gap-1">
                    {group.heading ? (
                      <h3 className="flex items-center gap-1.5 text-sm font-medium text-muted-foreground">
                        {group.heading}
                        <span className="font-normal">{group.issues.length}</span>
                      </h3>
                    ) : null}
                    <ul className="divide-y border-y">
                      {group.issues.map((issue) => {
                        const open = issue.state === "open";
                        const StateIcon = open ? CircleDot : CircleCheck;
                        return (
                          <li key={issue.id} className="flex items-start gap-3 py-2.5">
                            <StateIcon
                              className={
                                open
                                  ? "mt-0.5 size-4 shrink-0 text-primary"
                                  : "mt-0.5 size-4 shrink-0 text-muted-foreground"
                              }
                              aria-label={open ? "Open" : "Closed"}
                            />
                            {/* On a phone the pickers go under the title instead of squeezing it into a narrow column. */}
                            <div className="flex min-w-0 flex-1 flex-col gap-2 sm:flex-row sm:items-start sm:gap-3">
                              <div className="min-w-0 flex-1">
                                <Link
                                  to="/planning/issues/$id"
                                  params={{ id: String(issue.id) }}
                                  className="font-medium outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                                >
                                  {issue.title}
                                </Link>
                                <p className="mt-0.5 text-xs text-muted-foreground">
                                  <span className="font-mono" title={issue.repoPath}>
                                    {issue.repoName}#{issue.number}
                                  </span>
                                  {open ? ` · ${statusLabel(issue.status)}` : " · Closed"}
                                  {issue.archived && !project.archived ? " · repo archived" : ""}
                                </p>
                              </div>
                              <div className="flex gap-2 empty:hidden sm:contents">
                                {activeEpics.length > 0 || issue.epicId !== null ? (
                                  <NativeSelect
                                    aria-label={`Epic for ${issue.title}`}
                                    value={issue.epicId ?? ""}
                                    disabled={busy}
                                    onChange={(event) =>
                                      void run(
                                        () =>
                                          setIssueEpic({
                                            data: { issueId: issue.id, epicId: event.target.value ? Number(event.target.value) : null },
                                          }),
                                        "Could not change the issue's epic.",
                                      )
                                    }
                                    className="min-w-0 flex-1 sm:w-auto sm:max-w-40 sm:flex-none"
                                  >
                                    <option value="">No epic</option>
                                    {/* Archived epics take no new issues, but the one an issue is already in stays listed. */}
                                    {project.epics
                                      .filter((epic) => !epic.archived || epic.id === issue.epicId)
                                      .map((epic) => (
                                        <option key={epic.id} value={epic.id}>
                                          {epic.archived ? `${epic.title} (archived)` : epic.title}
                                        </option>
                                      ))}
                                  </NativeSelect>
                                ) : null}
                                {activeMilestones.length > 0 || issue.milestoneId !== null ? (
                                  <NativeSelect
                                    aria-label={`Milestone for ${issue.title}`}
                                    value={issue.milestoneId ?? ""}
                                    disabled={busy}
                                    onChange={(event) =>
                                      void run(
                                        () =>
                                          setIssueMilestone({
                                            data: {
                                              issueId: issue.id,
                                              milestoneId: event.target.value ? Number(event.target.value) : null,
                                            },
                                          }),
                                        "Could not change the issue's milestone.",
                                      )
                                    }
                                    className="min-w-0 flex-1 sm:w-auto sm:max-w-40 sm:flex-none"
                                  >
                                    <option value="">No milestone</option>
                                    {/* Archived milestones take no new issues, but the one an issue is already in stays listed. */}
                                    {project.milestones
                                      .filter((milestone) => !milestone.archived || milestone.id === issue.milestoneId)
                                      .map((milestone) => (
                                        <option key={milestone.id} value={milestone.id}>
                                          {milestone.archived ? `${milestone.title} (archived)` : milestone.title}
                                        </option>
                                      ))}
                                  </NativeSelect>
                                ) : null}
                              </div>
                            </div>
                            <Button
                              variant="ghost"
                              size="icon"
                              aria-label={`Remove ${issue.title} from this project`}
                              disabled={busy}
                              onClick={() =>
                                void run(
                                  () => setIssueProject({ data: { issueId: issue.id, projectId: null } }),
                                  "Could not remove the issue.",
                                )
                              }
                            >
                              <X aria-hidden />
                            </Button>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                ))}
              </div>
            )}
          </section>
        </TabsContent>

        <TabsContent value="epics">
          <EpicList projectId={project.id} epics={project.epics} limits={project.epicLimits} readOnly={project.archived} />
        </TabsContent>

        <TabsContent value="github">
          <ProjectGitHubPreview
            projectId={project.id}
            repoPaths={[
              ...project.repos.map((repo) => repo.relativePath),
              ...project.remotes.filter((remote) => remote.provider === "github").map((remote) => remote.fullName),
            ]}
          />
        </TabsContent>
      </Tabs>
    </div>
  );
}
