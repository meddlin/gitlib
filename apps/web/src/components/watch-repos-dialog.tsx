import { Link } from "@tanstack/react-router";
import { ShieldPlus } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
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
import { CodeText } from "#/components/watched-repos";
import { getWatchedRepos, watchRepositories, type WatchedListView } from "#/server/appsec-watch";
import type { RepoView } from "#/server/repos";

function matches(path: string, query: string): boolean {
  const haystack = path.toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((term) => haystack.includes(term));
}

/**
 * Bulk add to appsec's watched list from the repository list: tick any number of clones and watch them together.
 * Repos already watched are shown ticked and cannot be ticked again; linked worktrees are left out (watch the clone).
 * Only rendered while appsec is on; the server functions answer 404 otherwise.
 */
export function WatchReposDialog({ repos, children }: { repos: readonly RepoView[]; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [watched, setWatched] = useState<WatchedListView | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ added: string[]; problems: { path: string; problem: string }[] } | null>(null);

  const watchedPaths = useMemo(() => new Set(watched?.repos.map((repo) => repo.path)), [watched]);
  const clones = useMemo(() => repos.filter((repo) => !repo.isWorktree), [repos]);
  const shown = clones.filter((repo) => matches(repo.relativePath, query));
  const pickable = shown.filter((repo) => !watchedPaths.has(repo.relativePath)).map((repo) => repo.relativePath);
  const allShownPicked = pickable.length > 0 && pickable.every((path) => picked.has(path));

  async function handleOpenChange(next: boolean) {
    setOpen(next);
    if (!next) return;
    setQuery("");
    setPicked(new Set());
    setError(null);
    setDone(null);
    setWatched(null);
    try {
      setWatched(await getWatchedRepos());
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not load the watched list.");
    }
  }

  function toggle(paths: readonly string[], on: boolean) {
    setPicked((previous) => {
      const next = new Set(previous);
      for (const path of paths) {
        if (on) next.add(path);
        else next.delete(path);
      }
      return next;
    });
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const result = await watchRepositories({ data: { paths: [...picked] } });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setWatched(result.view);
      const added = new Set(result.added);
      setDone({
        added: result.added,
        problems: result.view.repos.flatMap((repo) => (added.has(repo.path) && repo.problem ? [{ path: repo.path, problem: repo.problem }] : [])),
      });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not watch the repositories.");
    } finally {
      setSaving(false);
    }
  }

  const count = picked.size;

  return (
    <Dialog open={open} onOpenChange={(next) => void handleOpenChange(next)}>
      <DialogTrigger asChild>{children}</DialogTrigger>
      <DialogContent className="sm:max-w-lg">
        {done ? (
          <div className="grid gap-4">
            <DialogHeader>
              <DialogTitle>Watching {done.added.length === 1 ? "1 repository" : `${done.added.length} repositories`}</DialogTitle>
              <DialogDescription>
                Their lineage, copies, refs and releases are recorded. The <Link to="/security" className="underline">Security page</Link>{" "}
                lists every watched repository.
              </DialogDescription>
            </DialogHeader>
            {done.problems.length > 0 ? (
              <ul className="grid gap-2 text-sm" aria-label="Repositories that can't be scanned">
                {done.problems.map(({ path, problem }) => (
                  <li key={path}>
                    <span className="font-mono">{path}</span>{" "}
                    <span className="text-muted-foreground">
                      <CodeText text={problem} />
                    </span>
                  </li>
                ))}
              </ul>
            ) : null}
            <DialogFooter>
              <Button type="button" onClick={() => setOpen(false)}>
                Done
              </Button>
            </DialogFooter>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="grid gap-4">
            <DialogHeader>
              <DialogTitle>Watch for security</DialogTitle>
              <DialogDescription>
                Appsec watches only the repositories you add. Tick as many as you like; each one's default branch and tags
                are what gets scanned.
              </DialogDescription>
            </DialogHeader>

            <div className="flex items-center gap-2">
              <Input
                type="search"
                aria-label="Search repositories"
                placeholder="Search repositories…"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                autoFocus
              />
              <Button type="button" variant="outline" disabled={pickable.length === 0} onClick={() => toggle(pickable, !allShownPicked)}>
                {allShownPicked ? "Clear shown" : "Select shown"}
              </Button>
            </div>

            <ul className="max-h-80 overflow-y-auto border-y" data-testid="watch-repos-list">
              {watched === null && !error ? (
                <li className="py-6 text-center text-sm text-muted-foreground">Loading…</li>
              ) : shown.length === 0 ? (
                <li className="py-6 text-center text-sm text-muted-foreground">No matching repositories.</li>
              ) : (
                shown.map((repo) => {
                  const already = watchedPaths.has(repo.relativePath);
                  return (
                    <li key={repo.relativePath}>
                      <label className="flex cursor-pointer items-center gap-3 rounded-sm px-1 py-1.5 hover:bg-accent has-disabled:cursor-default has-disabled:hover:bg-transparent">
                        <input
                          type="checkbox"
                          className="size-4 shrink-0 accent-primary"
                          checked={already || picked.has(repo.relativePath)}
                          disabled={already}
                          onChange={(event) => toggle([repo.relativePath], event.target.checked)}
                        />
                        <span className="min-w-0 flex-1 truncate font-mono text-sm">{repo.relativePath}</span>
                        {already ? <span className="text-xs text-muted-foreground">watched</span> : null}
                      </label>
                    </li>
                  );
                })
              )}
            </ul>

            {error ? (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            ) : null}

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={saving || count === 0}>
                <ShieldPlus aria-hidden />
                {saving ? "Watching…" : count === 0 ? "Watch" : `Watch ${count} ${count === 1 ? "repository" : "repositories"}`}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
