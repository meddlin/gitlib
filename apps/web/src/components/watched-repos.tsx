import { Link } from "@tanstack/react-router";
import { RefreshCw, TriangleAlert } from "lucide-react";
import { useEffect, useState } from "react";
import { Badge } from "#/components/ui/badge";
import { Button } from "#/components/ui/button";
import { formatAgo } from "#/lib/format";
import { cn } from "#/lib/utils";
import { getWatchedRepos, syncWatchedRepos, unwatchRepository, type WatchedListView, type WatchedRepoView } from "#/server/appsec-watch";

const short = (commit: string) => commit.slice(0, 12);

/** Text from appsec (written for the CLI too), with its `commands` shown as code. */
export function CodeText({ text }: { text: string }) {
  return (
    <>
      {text.split("`").map((part, index) =>
        index % 2 === 1 ? (
          <code key={index} className="font-mono">
            {part}
          </code>
        ) : (
          part
        ),
      )}
    </>
  );
}
const branchName = (ref: string) => ref.replace(/^refs\/(?:heads|remotes)\//, "");

/**
 * Appsec's watched list on the Security page: each repository's lineage, default-branch tip, tags, releases and forge
 * copies, or why it can't be scanned. Loaded after the page renders, since reading it may look at git.
 */
export function WatchedRepos() {
  const [view, setView] = useState<WatchedListView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    getWatchedRepos()
      .then((loaded) => !cancelled && setView(loaded))
      .catch((caught: unknown) => !cancelled && setError(caught instanceof Error ? caught.message : "Could not load the watched list."));
    return () => {
      cancelled = true;
    };
  }, []);

  async function act(key: string, work: () => Promise<{ ok: true; view: WatchedListView } | { ok: false; error: string }>) {
    setBusy(key);
    setError(null);
    try {
      const result = await work();
      if (result.ok) setView(result.view);
      else setError(result.error);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Something went wrong.");
    } finally {
      setBusy(null);
    }
  }

  const sync = view?.lastSync;
  return (
    <section className="grid gap-3" aria-labelledby="watched-heading">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <h2 id="watched-heading" className="text-lg font-semibold tracking-tight">
            Watched repositories
          </h2>
          <p className="text-sm text-muted-foreground">
            Only the repositories you add. Add them from the{" "}
            <Link to="/" className="underline">
              repository list
            </Link>{" "}
            (Watch for security…) or with <span className="font-mono text-xs">gitlib appsec watch add</span>.
            {sync ? ` Last synced ${formatAgo(sync.endedAt ?? sync.startedAt)}${sync.outcome === "partial" ? ", with problems" : sync.outcome === null ? " (still running)" : ""}.` : ""}
          </p>
        </div>
        <Button type="button" variant="outline" size="sm" disabled={busy !== null || view === null} onClick={() => void act("sync", () => syncWatchedRepos())}>
          <RefreshCw className={cn("size-3.5", busy === "sync" && "animate-spin")} aria-hidden />
          {busy === "sync" ? "Syncing…" : "Sync now"}
        </Button>
      </div>

      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {sync?.outcome === "partial" && sync.errors.length > 0 ? (
        <p role="status" className="inline-flex items-start gap-2 border bg-muted/40 px-3 py-2 text-sm">
          <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          <span>Some things could not be looked up in the last sync: {sync.errors.slice(0, 3).join("; ")}</span>
        </p>
      ) : null}

      {view === null ? (
        error ? null : <p className="border-y py-6 text-center text-sm text-muted-foreground">Loading watched repositories…</p>
      ) : view.repos.length === 0 ? (
        <p className="border-y py-10 text-center text-sm text-muted-foreground">No repositories are watched yet.</p>
      ) : (
        <ul className="divide-y border-y" aria-label="Watched repositories" data-testid="watched-repo-list">
          {view.repos.map((repo) => (
            <WatchedRow key={repo.copy} repo={repo} busy={busy === repo.copy} onRemove={() => void act(repo.copy, () => unwatchRepository({ data: { copy: repo.copy } }))} />
          ))}
        </ul>
      )}
    </section>
  );
}

function WatchedRow({ repo, busy, onRemove }: { repo: WatchedRepoView; busy: boolean; onRemove: () => void }) {
  return (
    <li className="flex flex-wrap items-start gap-x-3 gap-y-2 py-3">
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-center gap-2">
          {repo.found ? (
            <Link to="/repos/$" params={{ _splat: repo.path }} className="font-mono font-medium hover:underline">
              {repo.path}
            </Link>
          ) : (
            <span className="font-mono font-medium">{repo.path}</span>
          )}
          {repo.canScan ? null : <Badge variant={repo.found ? "secondary" : "destructive"}>{repo.found ? "Can't be scanned" : "Not found"}</Badge>}
        </p>
        {repo.problem ? (
          <p className="mt-0.5 text-xs text-muted-foreground">
            <CodeText text={repo.problem} />
          </p>
        ) : (
          <p className="mt-0.5 flex flex-wrap gap-x-3 text-xs text-muted-foreground">
            <span title={repo.lineageRoot ?? undefined}>lineage {short(repo.lineageRoot ?? "")}</span>
            {repo.defaultBranch && repo.defaultTip ? (
              <span>
                {branchName(repo.defaultBranch)} @ <span className="font-mono">{short(repo.defaultTip)}</span>
              </span>
            ) : null}
            <span>
              {repo.tags} {repo.tags === 1 ? "tag" : "tags"}
            </span>
            <span>
              {repo.releases} {repo.releases === 1 ? "release" : "releases"}
            </span>
          </p>
        )}
        {repo.tipWarning ? (
          <p className="mt-0.5 inline-flex items-start gap-1.5 text-xs text-amber-800 dark:text-amber-300" data-testid="tip-behind">
            <TriangleAlert className="mt-0.5 size-3 shrink-0" aria-hidden />
            <span>{repo.tipWarning}</span>
          </p>
        ) : null}
        {repo.forgeCopies.length > 0 ? (
          <p className="mt-0.5 flex flex-wrap gap-x-3 text-xs text-muted-foreground">
            {repo.forgeCopies.map((forge) => (
              <span key={forge.remote}>
                {forge.remote}:{" "}
                {forge.url ? (
                  <a href={forge.url} target="_blank" rel="noreferrer" className="hover:underline">
                    {forge.label}
                  </a>
                ) : (
                  forge.label
                )}
              </span>
            ))}
          </p>
        ) : null}
      </div>
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={busy}
        onClick={onRemove}
        aria-label={`Stop watching ${repo.path}`}
        title="Stop watching; what gitlib recorded is kept"
      >
        {busy ? "Removing…" : "Remove"}
      </Button>
    </li>
  );
}
