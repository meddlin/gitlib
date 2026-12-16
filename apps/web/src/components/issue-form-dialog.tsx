import { useRouter } from "@tanstack/react-router";
import { useState, type ReactNode } from "react";
import { Button } from "#/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "#/components/ui/dialog";
import { Input } from "#/components/ui/input";
import { Label } from "#/components/ui/label";
import { NativeSelect } from "#/components/ui/native-select";
import { Textarea } from "#/components/ui/textarea";
import type { MilestoneOption } from "#/server/milestones";
import {
  createLocalIssue,
  updateLocalIssue,
  type LocalIssueView,
  type PlanningRepoOption,
  type PlanningView,
} from "#/server/planning";

type Props = {
  limits: PlanningView["limits"];
  /** Called with the saved issue once it is stored. */
  onSaved?: (issue: LocalIssueView) => void;
  children: ReactNode;
} & (
  | {
      mode: "create";
      /** Every repo an issue can be filed against. */
      repos: PlanningRepoOption[];
      /**
       * More repos, listed apart under `otherReposLabel`: on a project's page, the repos not in the project yet
       * (filing an issue against one adds it to the project).
       */
      otherRepos?: PlanningRepoOption[];
      otherReposLabel?: string;
      /** Pre-selected repo (its relativePath), e.g. the one the list is filtered to. */
      defaultRepo?: string;
      /** Files the issue under this project as it is created, and offers its milestones to put it in. */
      project?: { id: number; name: string; milestones: MilestoneOption[] };
      defaultMilestoneId?: number;
    }
  | { mode: "edit"; issue: LocalIssueView }
);

/** Files a new local issue against any repo, or edits the title and description of an existing one. */
export function IssueFormDialog(props: Props) {
  const { limits, onSaved, children } = props;
  const router = useRouter();
  const editing = props.mode === "edit" ? props.issue : null;
  const creating = props.mode === "create" ? props : null;
  const project = creating?.project ?? null;
  const initial = {
    repo: creating?.defaultRepo ?? "",
    milestone: creating?.defaultMilestoneId ? String(creating.defaultMilestoneId) : "",
    title: editing?.title ?? "",
    body: editing?.body ?? "",
  };

  const [open, setOpen] = useState(false);
  const [repo, setRepo] = useState(initial.repo);
  const [milestone, setMilestone] = useState(initial.milestone);
  const [title, setTitle] = useState(initial.title);
  const [body, setBody] = useState(initial.body);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function handleOpenChange(next: boolean) {
    if (next) {
      setRepo(initial.repo);
      setMilestone(initial.milestone);
      setTitle(initial.title);
      setBody(initial.body);
      setError(null);
    }
    setOpen(next);
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const saved = editing
        ? await updateLocalIssue({ data: { id: editing.id, title, body } })
        : await createLocalIssue({
            data: {
              repo,
              title,
              body,
              projectId: project?.id ?? null,
              milestoneId: project && milestone ? Number(milestone) : null,
            },
          });
      await router.invalidate();
      setOpen(false);
      onSaved?.(saved);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not save the issue.");
    } finally {
      setSaving(false);
    }
  }

  const idPrefix = editing ? `issue-${editing.id}` : "new-issue";

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogTrigger asChild>{children}</DialogTrigger>
      <DialogContent className="sm:max-w-xl">
        <form onSubmit={handleSubmit} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>{editing ? `Edit ${editing.repoName}#${editing.number}` : "New issue"}</DialogTitle>
            <DialogDescription>
              {editing
                ? "Changes are saved in gitlib only."
                : `${project ? `Filed under ${project.name}. ` : ""}Stored in gitlib only. Nothing is created on GitHub or GitLab.`}
            </DialogDescription>
          </DialogHeader>

          {creating ? (
            <div className="grid gap-2">
              <Label htmlFor={`${idPrefix}-repo`}>Repository</Label>
              <NativeSelect
                id={`${idPrefix}-repo`}
                value={repo}
                onChange={(event) => setRepo(event.target.value)}
                required
              >
                <option value="" disabled>
                  Choose a repository…
                </option>
                {creating.otherRepos?.length ? (
                  <>
                    {creating.repos.length > 0 ? (
                      <optgroup label={project ? `In ${project.name}` : "Repositories"}>
                        <RepoOptions repos={creating.repos} />
                      </optgroup>
                    ) : null}
                    <optgroup label={creating.otherReposLabel ?? "Other repositories"}>
                      <RepoOptions repos={creating.otherRepos} />
                    </optgroup>
                  </>
                ) : (
                  <RepoOptions repos={creating.repos} />
                )}
              </NativeSelect>
            </div>
          ) : null}

          {project && project.milestones.length > 0 ? (
            <div className="grid gap-2">
              <Label htmlFor={`${idPrefix}-milestone`}>Milestone</Label>
              <NativeSelect
                id={`${idPrefix}-milestone`}
                value={milestone}
                onChange={(event) => setMilestone(event.target.value)}
              >
                <option value="">No milestone</option>
                {project.milestones.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.title}
                  </option>
                ))}
              </NativeSelect>
            </div>
          ) : null}

          <div className="grid gap-2">
            <Label htmlFor={`${idPrefix}-title`}>Title</Label>
            <Input
              id={`${idPrefix}-title`}
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              maxLength={limits.title}
              placeholder="Short summary of the work"
              required
              autoFocus={props.mode === "edit" || initial.repo !== ""}
            />
          </div>

          <div className="grid gap-2">
            <Label htmlFor={`${idPrefix}-body`}>Description</Label>
            <Textarea
              id={`${idPrefix}-body`}
              value={body}
              onChange={(event) => setBody(event.target.value)}
              maxLength={limits.body}
              rows={8}
              className="max-h-80 font-mono md:text-sm"
              placeholder="Optional. Markdown is supported."
            />
          </div>

          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={saving}>
              {saving ? "Saving…" : editing ? "Save" : "Create issue"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function RepoOptions({ repos }: { repos: PlanningRepoOption[] }) {
  return repos.map((option) => (
    <option key={option.relativePath} value={option.relativePath}>
      {option.relativePath}
    </option>
  ));
}
