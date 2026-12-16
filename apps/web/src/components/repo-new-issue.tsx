import { Link } from "@tanstack/react-router";
import { CircleCheck, HardDrive } from "lucide-react";
import { useState } from "react";
import { Badge } from "#/components/ui/badge";
import { Button } from "#/components/ui/button";
import { Input } from "#/components/ui/input";
import { Label } from "#/components/ui/label";
import { Textarea } from "#/components/ui/textarea";
import { formatDate } from "#/lib/format";
import { statusLabel } from "#/lib/issue-status";
import { useServerData } from "#/lib/use-server-data";
import { createLocalIssue, getRepoPlanning, type LocalIssueView, type RepoPlanningView } from "#/server/planning";

const loadPlanning = (relativePath: string) => getRepoPlanning({ data: { relativePath } });
const planningFailed = (error: string): RepoPlanningView & { error: string } => ({
  issues: [],
  limits: { title: 0, body: 0 },
  error,
});

function IssueLink({ issue }: { issue: LocalIssueView }) {
  return (
    <Link
      to="/planning/issues/$id"
      params={{ id: String(issue.id) }}
      className="font-medium outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
    >
      {issue.title}
    </Link>
  );
}

/**
 * Files a gitlib planning issue against this repository, and lists the ones already open for it.
 * Like every planning issue it is stored in gitlib only; nothing is created on GitHub or GitLab.
 */
export function RepoNewIssue({ relativePath }: { relativePath: string }) {
  const loaded = useServerData<RepoPlanningView & { error?: string }>(relativePath, loadPlanning, planningFailed);
  // Issues filed from this tab since it loaded, newest first; the server copy above was read when the tab opened.
  const [filed, setFiled] = useState<{ path: string; issues: LocalIssueView[] }>({ path: relativePath, issues: [] });
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (loaded.status === "loading") return <p className="text-sm text-muted-foreground">Loading…</p>;
  if (loaded.value.error) {
    return (
      <p role="alert" className="text-sm text-destructive">
        {loaded.value.error}
      </p>
    );
  }

  const { limits } = loaded.value;
  const justFiled = filed.path === relativePath ? filed.issues : [];
  const filedIds = new Set(justFiled.map((issue) => issue.id));
  const open = [...justFiled, ...loaded.value.issues.filter((issue) => !filedIds.has(issue.id))];
  const latest = justFiled[0];

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const issue = await createLocalIssue({ data: { repo: relativePath, title, body } });
      setFiled((prev) => ({ path: relativePath, issues: [issue, ...(prev.path === relativePath ? prev.issues : [])] }));
      setTitle("");
      setBody("");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not create the issue.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <section aria-label="New planning issue" className="flex flex-col gap-6">
      <p className="inline-flex items-center gap-2 border bg-muted/40 px-3 py-2 text-sm">
        <HardDrive className="size-4 shrink-0" aria-hidden />
        <span>
          Issues are stored in <span className="font-semibold">gitlib</span> only. Nothing is created on GitHub or
          GitLab.
        </span>
      </p>

      <form onSubmit={handleSubmit} className="grid gap-4">
        <div className="grid gap-2">
          <Label htmlFor="repo-new-issue-title">Title</Label>
          <Input
            id="repo-new-issue-title"
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            maxLength={limits.title}
            placeholder="Short summary of the work"
            required
          />
        </div>

        <div className="grid gap-2">
          <Label htmlFor="repo-new-issue-body">Description</Label>
          <Textarea
            id="repo-new-issue-body"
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

        <div className="flex flex-wrap items-center justify-between gap-3">
          {latest ? (
            <p role="status" className="inline-flex items-center gap-1.5 text-sm text-muted-foreground">
              <CircleCheck className="size-4 text-emerald-600 dark:text-emerald-400" aria-hidden />
              Created{" "}
              <Link
                to="/planning/issues/$id"
                params={{ id: String(latest.id) }}
                className="font-medium text-foreground underline-offset-2 hover:underline"
              >
                {latest.repoName}#{latest.number}
              </Link>
            </p>
          ) : (
            <span />
          )}
          <Button type="submit" disabled={saving || title.trim() === ""}>
            {saving ? "Creating…" : "Create issue"}
          </Button>
        </div>
      </form>

      <div>
        <h3 className="mb-3 text-xs font-medium tracking-wide text-muted-foreground uppercase">
          {open.length === 0
            ? "No open planning issues"
            : `${open.length} open planning ${open.length === 1 ? "issue" : "issues"}`}
        </h3>
        {open.length > 0 ? (
          <ul className="divide-y border-y" data-testid="repo-planning-issues">
            {open.map((issue) => (
              <li key={issue.id} className="flex items-start justify-between gap-4 py-3">
                <div className="min-w-0">
                  <IssueLink issue={issue} />
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {issue.repoName}#{issue.number} · updated {formatDate(issue.updatedAt)}
                  </p>
                </div>
                <Badge variant="outline" className="shrink-0">
                  {statusLabel(issue.status)}
                </Badge>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </section>
  );
}
