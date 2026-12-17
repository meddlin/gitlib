import { Link } from "@tanstack/react-router";
import { KeyRound, TriangleAlert } from "lucide-react";
import { useState, type ReactNode } from "react";
import type { CopySecrets, RotationStatus, SecretIssue, SecretKeyState, SecretOverview, SecretPlace } from "@gitlib/appsec";
import { Badge } from "#/components/ui/badge";
import { Button } from "#/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "#/components/ui/dialog";
import { Input } from "#/components/ui/input";
import { Label } from "#/components/ui/label";
import { NativeSelect } from "#/components/ui/native-select";
import { Textarea } from "#/components/ui/textarea";
import { RelativeTime } from "#/components/relative-time";
import { actorText, History, IssueAge, ROTATION_TEXT, useAct } from "#/components/appsec-issues";
import { setSecretRotation } from "#/server/appsec-issues";

// Committed secrets on the Security page and a repository's Security tab (E8): one issue per secret across every
// repository, where it was committed, and the rotation status you set. gitlib never has a secret's value or the code
// around it, so nothing here can show one: a secret is named by the rule that found it and where it was committed.

const short = (commit: string) => commit.slice(0, 12);

function RotationBadge({ status }: { status: RotationStatus }) {
  const closed = status === "rotated" || status === "not_a_secret";
  return (
    <Badge
      variant={closed ? "secondary" : "outline"}
      className={status === "not_rotated" ? "border-red-500/50 text-red-800 dark:text-red-300" : status === "in_progress" ? "border-amber-500/50 text-amber-800 dark:text-amber-300" : undefined}
    >
      {ROTATION_TEXT[status]}
    </Badge>
  );
}

/** What the key's state means, or nothing when all is well. */
export function SecretKeyNotice({ secretKey }: { secretKey: SecretKeyState }) {
  let text: ReactNode = null;
  if (secretKey.error) text = secretKey.error;
  else if (secretKey.missing) {
    text = (
      <>
        The secret-hashing key is missing from <code className="font-mono">{secretKey.path}</code>, so secret scans are stopped. Restore it from a backup to
        keep matching secrets to their issues, or start a new one with <code className="font-mono">gitlib appsec secret-key --new</code> (secrets found
        from then on become new issues).
      </>
    );
  } else if (secretKey.changed) {
    const others = secretKey.recorded.filter((entry) => entry.id !== secretKey.id).map((entry) => entry.id);
    text = (
      <>
        Some secrets were hashed with another key ({others.join(", ")}) than the one in the app home ({secretKey.id}): found again, they become new issues.
        Restore that key from a backup to match them.
      </>
    );
  }
  if (!text) return null;
  return (
    <p role="alert" className="inline-flex items-start gap-2 border border-amber-500/40 bg-amber-500/5 px-3 py-2 text-xs" data-testid="secret-key-notice">
      <KeyRound className="mt-0.5 size-3.5 shrink-0" aria-hidden />
      <span>{text}</span>
    </p>
  );
}

/** Sets where a secret stands: not rotated, rotation in progress, rotated, or not a secret. */
function RotationDialog({ secret, onChanged, children }: { secret: SecretIssue; onChanged: () => void; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<RotationStatus>("rotated");
  const [reason, setReason] = useState("");
  const [at, setAt] = useState("");
  const { act, error, busy } = useAct(onChanged);

  function reset(next: boolean) {
    if (next) {
      setStatus(secret.status === "not_rotated" ? "rotated" : secret.status);
      setReason("");
      setAt("");
    }
    setOpen(next);
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const done = await act(() => setSecretRotation({ data: { issue: secret.issue, status, reason: reason.trim() || null, at: at || null } }));
    if (done) setOpen(false);
  }

  const id = `rotation-${secret.handle}`;
  return (
    <Dialog open={open} onOpenChange={reset}>
      <DialogTrigger asChild>{children}</DialogTrigger>
      <DialogContent className="sm:max-w-lg">
        <form onSubmit={submit} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>
              {secret.rule} · {secret.handle}
            </DialogTitle>
            <DialogDescription>
              Where this secret stands, for every repository it was committed in. Rotated and not a secret close it. Each change is kept in its history with
              who made it and when.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-2">
            <Label htmlFor={`${id}-status`}>Rotation status</Label>
            <NativeSelect id={`${id}-status`} value={status} onChange={(event) => setStatus(event.target.value as RotationStatus)}>
              {(Object.keys(ROTATION_TEXT) as RotationStatus[]).map((value) => (
                <option key={value} value={value}>
                  {ROTATION_TEXT[value]}
                </option>
              ))}
            </NativeSelect>
          </div>
          <div className="grid gap-2">
            <Label htmlFor={`${id}-reason`}>{status === "not_a_secret" ? "Why it is not a secret (required)" : "Note"}</Label>
            <Textarea
              id={`${id}-reason`}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              maxLength={2000}
              rows={3}
              required={status === "not_a_secret"}
              placeholder={status === "rotated" ? "What was rotated, and where the new one lives (never the secret itself)" : undefined}
            />
          </div>
          <div className="grid gap-2">
            <Label htmlFor={`${id}-at`}>When it happened</Label>
            <Input id={`${id}-at`} type="date" value={at} onChange={(event) => setAt(event.target.value)} />
            <p className="text-xs text-muted-foreground">Empty: now. Earlier is shown as backdated.</p>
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
            <Button type="submit" disabled={busy}>
              {busy ? "Saving…" : "Set status"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function PlaceText({ place }: { place: SecretPlace }) {
  return (
    <>
      <span className="font-mono">
        {place.file}:{place.line}
      </span>{" "}
      <span className="text-muted-foreground">
        in commit <span className="font-mono">{short(place.commit)}</span>
        {place.commitDate ? ` (${place.commitDate.slice(0, 10)})` : ""}
      </span>
    </>
  );
}

function SecretRow({ secret, copy, onChanged, showRepos }: { secret: SecretIssue; copy: string | null; onChanged: () => void; showRepos: boolean }) {
  const here = copy ? secret.places.filter((place) => place.copy === copy) : secret.places;
  const elsewhere = secret.repos.filter((repo) => repo.copy !== copy);
  return (
    <li className="py-2" data-testid="secret" data-state={secret.state} data-issue={secret.handle}>
      <details className="group">
        <summary className="cursor-pointer list-none [&::-webkit-details-marker]:hidden">
          <span className="grid gap-1">
            <span className="flex flex-wrap items-center gap-2">
              <RotationBadge status={secret.status} />
              <span className="font-mono text-sm font-medium">{secret.rule}</span>
              <span className="font-mono text-xs text-muted-foreground">{secret.handle}</span>
              {secret.occurrences > 1 ? <Badge variant="outline">{secret.occurrences} places</Badge> : null}
              {secret.mergedFrom.length > 0 ? <Badge variant="outline">{secret.mergedFrom.length + 1} merged</Badge> : null}
            </span>
            <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
              {here[0] ? <PlaceText place={here[0]} /> : null}
              {here.length > 1 ? (
                <span className="text-muted-foreground">
                  and {here.length - 1} more{copy ? " here" : ""}
                </span>
              ) : null}
              {secret.state === "open" ? <IssueAge issue={secret} /> : <IssueAge issue={secret} prefix="first seen" />}
            </span>
            {showRepos || elsewhere.length > 0 ? (
              <span className="flex flex-wrap gap-x-2 text-xs">
                {copy ? <span className="text-muted-foreground">Also in</span> : null}
                {(copy ? elsewhere : secret.repos).map((repo) => (
                  <Link
                    key={repo.copy}
                    to="/repos/$"
                    params={{ _splat: repo.path }}
                    search={{ tab: "security" }}
                    className="font-mono hover:underline"
                    onClick={(event) => event.stopPropagation()}
                  >
                    {repo.path}
                  </Link>
                ))}
              </span>
            ) : null}
          </span>
        </summary>
        <div className="mt-3 grid gap-3 pl-2 text-sm">
          {secret.description ? <p className="text-xs text-muted-foreground">{secret.description}</p> : null}
          <div className="grid gap-1 text-xs">
            <p className="font-medium">Committed in {secret.occurrences === 1 ? "1 place" : `${secret.occurrences} places`}</p>
            <ul className="grid gap-1" aria-label="Where it was committed">
              {secret.places.map((place, index) => (
                <li key={index}>
                  {place.path ? <span className="font-mono">{place.path}</span> : <span className="text-muted-foreground">a repository no longer watched</span>} ·{" "}
                  <PlaceText place={place} />
                </li>
              ))}
            </ul>
            {secret.places.length < secret.occurrences ? <p className="text-muted-foreground">… and {secret.occurrences - secret.places.length} more.</p> : null}
          </div>
          <dl className="grid grid-cols-[8rem_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
            <dt className="text-muted-foreground">Issue</dt>
            <dd className="font-mono" title={secret.issue}>
              {secret.handle}
            </dd>
            <dt className="text-muted-foreground">First seen</dt>
            <dd>
              <RelativeTime iso={secret.firstSeen} />
            </dd>
            <dt className="text-muted-foreground">Hashed with key</dt>
            <dd className="font-mono">{secret.keyId ?? "unknown"}</dd>
          </dl>
          {secret.rotation ? (
            <p className="border bg-muted/40 px-3 py-2 text-xs" data-testid="rotation">
              <span className="font-medium">{ROTATION_TEXT[secret.rotation.status]}</span>
              {secret.rotation.reason ? <> · “{secret.rotation.reason}”</> : null} · {actorText(secret.rotation.actor)}, <RelativeTime iso={secret.rotation.recordedAt} />
              {secret.rotation.backdated ? (
                <>
                  {" "}
                  (as of <RelativeTime iso={secret.rotation.validFrom} />, backdated)
                </>
              ) : null}
            </p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <RotationDialog secret={secret} onChanged={onChanged}>
              <Button type="button" size="xs" variant="outline">
                Set rotation status…
              </Button>
            </RotationDialog>
          </div>
          <History events={secret.history} copy={copy} />
        </div>
      </details>
    </li>
  );
}

function SecretList({ secrets, copy, onChanged, showRepos, label }: { secrets: readonly SecretIssue[]; copy: string | null; onChanged: () => void; showRepos: boolean; label: string }) {
  return (
    <ul className="divide-y border-y" aria-label={label}>
      {secrets.map((secret) => (
        <SecretRow key={secret.issue} secret={secret} copy={copy} onChanged={onChanged} showRepos={showRepos} />
      ))}
    </ul>
  );
}

function scanText(view: CopySecrets): ReactNode {
  const { last, lastOk } = view.coverage;
  if (last?.outcome === "skipped") return <>Its history is not scanned: {last.reason}</>;
  if (!lastOk) return last?.outcome === "failed" ? <>Its history could not be scanned yet: {last.reason}</> : "Its history has not been scanned yet.";
  return (
    <>
      History scanned <RelativeTime iso={lastOk.endedAt ?? lastOk.startedAt} /> ({view.coverage.scannedHeads} {view.coverage.scannedHeads === 1 ? "commit" : "commits"} and
      everything before them)
      {last && last.outcome === "failed" ? <>; the newest scan failed: {last.reason}</> : "."}
    </>
  );
}

/** The secrets committed in a repository's history, on its Security tab. */
export function RepoSecrets({ view, copy, onChanged }: { view: CopySecrets; copy: string | null; onChanged: () => void }) {
  const open = view.issues.filter((secret) => secret.state === "open");
  const closed = view.issues.filter((secret) => secret.state !== "open");
  return (
    <section className="grid gap-4" aria-labelledby="secrets-heading" data-testid="repo-secrets">
      <div>
        <h3 id="secrets-heading" className="text-base font-semibold">
          Secrets
        </h3>
        <p className="text-sm text-muted-foreground">
          Secrets Gitleaks found committed anywhere in this repository's history. One per secret, across every repository it was committed in; gitlib keeps a
          keyed hash and where it is, never the secret. A committed secret stays in the history, so it is open until you rotate it (or mark it not a secret).
        </p>
        <p className="mt-1 text-xs text-muted-foreground" data-testid="secret-scan">
          {scanText(view)}
        </p>
      </div>
      <SecretKeyNotice secretKey={view.key} />
      {view.unsorted > 0 ? (
        <p role="status" className="inline-flex items-start gap-2 border bg-muted/40 px-3 py-2 text-xs">
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          {view.unsorted} secret {view.unsorted === 1 ? "finding is" : "findings are"} not sorted into issues yet.
        </p>
      ) : null}
      <div className="grid gap-1">
        <h4 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">Not rotated ({open.length})</h4>
        {open.length === 0 ? (
          <p className="border-y py-4 text-center text-sm text-muted-foreground">No open secrets in this repository's scanned history.</p>
        ) : (
          <SecretList secrets={open} copy={copy} onChanged={onChanged} showRepos={false} label="Open secrets" />
        )}
      </div>
      {closed.length > 0 ? (
        <details className="grid gap-1">
          <summary className="cursor-pointer text-xs font-medium tracking-wide text-muted-foreground uppercase">Rotated or not a secret ({closed.length})</summary>
          <div className="mt-1">
            <SecretList secrets={closed} copy={copy} onChanged={onChanged} showRepos={false} label="Closed secrets" />
          </div>
        </details>
      ) : null}
    </section>
  );
}

/** Committed secrets across every watched repository, on the Security page. */
export function SecretsOverview({ overview, onChanged }: { overview: SecretOverview; onChanged: () => void }) {
  return (
    <section className="grid gap-3" aria-labelledby="secrets-overview-heading" data-testid="secrets-overview">
      <div>
        <h2 id="secrets-overview-heading" className="text-lg font-semibold tracking-tight">
          Committed secrets
        </h2>
        <p className="text-sm text-muted-foreground">
          One per secret, wherever it was committed, until it is rotated or marked not a secret.
          {overview.closed > 0 || overview.notWatched > 0
            ? ` ${[overview.closed > 0 ? `${overview.closed} rotated or not a secret` : null, overview.notWatched > 0 ? `${overview.notWatched} only in repositories no longer watched` : null].filter(Boolean).join(", ")}.`
            : ""}
        </p>
      </div>
      <SecretKeyNotice secretKey={overview.key} />
      {overview.open.length === 0 ? (
        <p className="border-y py-6 text-center text-sm text-muted-foreground">No secrets to rotate in any watched repository's scanned history.</p>
      ) : (
        <SecretList secrets={overview.open} copy={null} onChanged={onChanged} showRepos label="Secrets to rotate" />
      )}
    </section>
  );
}
