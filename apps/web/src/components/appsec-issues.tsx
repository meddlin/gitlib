import { Link } from "@tanstack/react-router";
import { GitPullRequestArrow, TriangleAlert } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import type {
  CommitState,
  CopyIssues,
  DependencyIssue,
  IssueOverview,
  IssueStatement,
  OverviewIssue,
  RotationStatus,
  SeverityLevel,
  TriageEvent,
  VexJustification,
  VexStatus,
} from "@gitlib/appsec";
import { Badge } from "#/components/ui/badge";
import { Button } from "#/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "#/components/ui/dialog";
import { Input } from "#/components/ui/input";
import { Label } from "#/components/ui/label";
import { NativeSelect } from "#/components/ui/native-select";
import { Textarea } from "#/components/ui/textarea";
import { RelativeTime } from "#/components/relative-time";
import { advisoryUrl, SEVERITY_ORDER, SeverityBadge, severityLabel, VulnerabilityLabel } from "#/components/appsec-findings";
import { correctAdvisoryAliases, mergeIssues, splitIssueByAdvisory, suppressIssue, unmergeIssue, withdrawIssueStatement } from "#/server/appsec-issues";

// Dependency issues on the Security page and a repository's Security tab: what is open, what was suppressed (OpenVEX
// statements) and by whom, when and why, merging and splitting, and the Dependabot link. Types only from @gitlib/appsec.

export const VEX_STATUS_TEXT: Record<VexStatus, string> = {
  not_affected: "Not affected",
  affected: "Affected",
  fixed: "Fixed",
  under_investigation: "Under investigation",
};

export const JUSTIFICATION_TEXT: Record<VexJustification, string> = {
  component_not_present: "Component not present",
  vulnerable_code_not_present: "Vulnerable code not present",
  vulnerable_code_not_in_execute_path: "Vulnerable code not in execute path",
  vulnerable_code_cannot_be_controlled_by_adversary: "Vulnerable code cannot be controlled by an adversary",
  inline_mitigations_already_exist: "Inline mitigations already exist",
};

/** Where a committed secret stands, in words (rotation status). */
export const ROTATION_TEXT: Record<RotationStatus, string> = {
  not_rotated: "Not rotated",
  in_progress: "Rotation in progress",
  rotated: "Rotated",
  not_a_secret: "Not a secret",
};

const BUCKET_TEXT: Record<string, string> = { ready: "ready to merge", "review-first": "review first", "needs-work": "needs work", waiting: "waiting" };

const handle = (issue: string) => issue.slice(0, 12);

/** Who did something, in words. There is no login yet, so a person is the client they used. */
export function actorText(actor: string): string {
  if (actor === "user:web") return "Someone in the web app";
  if (actor === "user:cli") return "Someone using the CLI";
  if (actor.startsWith("user:")) return actor.slice(5);
  if (actor.startsWith("job:")) return "gitlib";
  return actor;
}

const DAY = 86_400_000;

/** "today", "3 days", "4 months": how long since `iso`, in whole units. */
export function ageText(iso: string, now: number): string {
  const days = Math.floor((now - Date.parse(iso)) / DAY);
  if (days < 1) return "less than a day";
  if (days < 60) return `${days} ${days === 1 ? "day" : "days"}`;
  const months = Math.floor(days / 30);
  if (months < 24) return `${months} months`;
  return `${Math.floor(days / 365)} years`;
}

export function useNow(): number | null {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/** "Open 12 days": an issue's age, from when gitlib first recorded it. */
export function IssueAge({ issue, prefix = "open" }: { issue: Pick<DependencyIssue, "firstSeen">; prefix?: string }) {
  const now = useNow();
  return (
    <span className="text-xs whitespace-nowrap text-muted-foreground" title={`First seen ${issue.firstSeen.slice(0, 16).replace("T", " ")} UTC`}>
      {now === null ? `first seen ${issue.firstSeen.slice(0, 10)}` : `${prefix} ${ageText(issue.firstSeen, now)}`}
    </span>
  );
}

function DependabotLine({ issue }: { issue: DependencyIssue }) {
  if (issue.dependabot.length === 0) return null;
  return (
    <span className="inline-flex flex-wrap items-center gap-1 text-xs" data-testid="dependabot-fix">
      <GitPullRequestArrow className="size-3.5 text-emerald-700 dark:text-emerald-400" aria-hidden />
      <span>Fix in progress:</span>
      {issue.dependabot.map((fix) => (
        <a key={`${fix.repo}#${fix.number}`} href={fix.url} target="_blank" rel="noreferrer" className="underline" title={fix.title}>
          Dependabot #{fix.number} ({BUCKET_TEXT[fix.bucket] ?? fix.bucket})
        </a>
      ))}
    </span>
  );
}

function StatementBadge({ statement }: { statement: IssueStatement }) {
  const closes = statement.status === "not_affected" || statement.status === "fixed";
  return (
    <Badge variant={closes ? "secondary" : "outline"} title={statement.justification ? JUSTIFICATION_TEXT[statement.justification] : undefined}>
      {VEX_STATUS_TEXT[statement.status]}
    </Badge>
  );
}

/** The one-line summary of an issue. */
function IssueSummary({ issue }: { issue: DependencyIssue }) {
  return (
    <span className="grid gap-1">
      <span className="flex flex-wrap items-center gap-2">
        <SeverityBadge level={issue.severity.level} score={issue.severity.score} />
        <span className="font-mono text-sm font-medium">
          {issue.name} <span className="text-muted-foreground">{issue.versions.join(", ")}</span>
        </span>
        <a href={advisoryUrl(issue.displayId)} target="_blank" rel="noreferrer" className="font-mono text-xs font-medium hover:underline" onClick={(event) => event.stopPropagation()}>
          {issue.displayId}
        </a>
        {issue.statement ? <StatementBadge statement={issue.statement} /> : null}
        {issue.state === "tags-only" ? <Badge variant="outline">Only in tags: {issue.tags.join(", ")}</Badge> : null}
        {issue.mergedFrom.length > 0 ? <Badge variant="outline">{issue.mergedFrom.length + 1} merged</Badge> : null}
      </span>
      <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="font-mono text-xs text-muted-foreground">{issue.manifest || "(no manifest)"}</span>
        {issue.state === "gone" ? <IssueAge issue={issue} prefix="first seen" /> : <IssueAge issue={issue} />}
        <DependabotLine issue={issue} />
      </span>
      {issue.summary ? <span className="text-xs text-muted-foreground">{issue.summary}</span> : null}
    </span>
  );
}

function scopeText(scope: string, copy: string | null): string {
  if (scope === "lineage") return "every copy of this repository";
  return scope === copy ? "this clone only" : `one other clone (${scope.slice(0, 14)}…)`;
}

function validText(statement: IssueStatement): ReactNode {
  return (
    <>
      in force from <RelativeTime iso={statement.validFrom} />
      {statement.validTo ? (
        <>
          {" "}
          until <RelativeTime iso={statement.validTo} />
        </>
      ) : null}
    </>
  );
}

/** One thing that happened to an issue, in words. */
function EventText({ event, copy }: { event: TriageEvent; copy: string | null }) {
  const who = <span className="font-medium" title={event.actor}>{actorText(event.actor)}</span>;
  switch (event.type) {
    case "first-seen":
      return <>gitlib first found {handle(event.issue)}.</>;
    case "statement": {
      const statement = event.statement;
      if (statement.withdrawn) {
        return (
          <>
            {who} withdrew the statement for {scopeText(statement.scope, copy)}
            {statement.reason ? <>: “{statement.reason}”</> : "."}
          </>
        );
      }
      return (
        <>
          {who} marked it <span className="font-medium">{VEX_STATUS_TEXT[statement.status].toLowerCase()}</span>
          {statement.justification ? ` (${JUSTIFICATION_TEXT[statement.justification].toLowerCase()})` : ""} for {scopeText(statement.scope, copy)}
          {statement.reason ? <>: “{statement.reason}”</> : ""}; {validText(statement)}.
          {statement.backdated ? (
            <Badge variant="outline" className="ml-1 border-amber-500/50 text-amber-800 dark:text-amber-300" title="Its start is earlier than when it was entered">
              backdated
            </Badge>
          ) : null}
        </>
      );
    }
    case "merge":
      return (
        <>
          {who} merged <span className="font-mono">{handle(event.issue)}</span> into <span className="font-mono">{handle(event.into)}</span>
          {event.reason ? <>: “{event.reason}”</> : "."}
        </>
      );
    case "unmerge":
      return (
        <>
          {who} unmerged <span className="font-mono">{handle(event.issue)}</span> from <span className="font-mono">{handle(event.from)}</span>
          {event.reason ? <>: “{event.reason}”</> : "."}
        </>
      );
    case "split":
      return (
        <>
          {who} split <span className="font-mono">{event.advisory}</span> off{event.from ? <> {handle(event.from)}</> : null} into{" "}
          <span className="font-mono">{handle(event.issue)}</span> ({event.occurrences} {event.occurrences === 1 ? "occurrence" : "occurrences"})
          {event.reason ? <>: “{event.reason}”</> : "."}
        </>
      );
    case "alias":
      return (
        <>
          {who} {event.withdrawn ? "withdrew the correction that" : "recorded that"} <span className="font-mono">{event.advisories[0]}</span> and{" "}
          <span className="font-mono">{event.advisories[1]}</span> {event.kind === "same" ? "are the same vulnerability" : "are different vulnerabilities"}
          {event.reason ? <>: “{event.reason}”</> : "."}
        </>
      );
    case "rotation":
      return (
        <>
          {who} set it to <span className="font-medium">{ROTATION_TEXT[event.rotation.status].toLowerCase()}</span>
          {event.rotation.reason ? <>: “{event.rotation.reason}”</> : ""}
          {event.rotation.backdated ? (
            <>
              {" "}
              (as of <RelativeTime iso={event.rotation.validFrom} />)
              <Badge variant="outline" className="ml-1 border-amber-500/50 text-amber-800 dark:text-amber-300" title="It says it happened before it was entered">
                backdated
              </Badge>
            </>
          ) : (
            "."
          )}
        </>
      );
  }
}

export function History({ events, copy }: { events: readonly TriageEvent[]; copy: string | null }) {
  if (events.length === 0) return null;
  return (
    <div className="grid gap-1">
      <p className="text-xs font-medium">History</p>
      <ol className="grid gap-1 border-l pl-3 text-xs" aria-label="History">
        {events.map((event, index) => (
          <li key={index} className="text-muted-foreground">
            <RelativeTime iso={event.at} /> · <EventText event={event} copy={copy} />
          </li>
        ))}
      </ol>
    </div>
  );
}

type Act = (work: () => Promise<{ ok: true } | { ok: false; error: string }>) => Promise<boolean>;

/** Runs a triage action, shows a refusal, and reloads the page's data when it worked. */
export function useAct(onChanged: () => void): { act: Act; error: string | null; busy: boolean } {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const act: Act = async (work) => {
    setBusy(true);
    setError(null);
    try {
      const result = await work();
      if (!result.ok) {
        setError(result.error);
        return false;
      }
      onChanged();
      return true;
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Something went wrong.");
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { act, error, busy };
}

/** Records an OpenVEX statement on an issue: suppress it (not affected, fixed) or note it (affected, under investigation). */
export function StatementDialog({ issue, copy, onChanged, children }: { issue: DependencyIssue; copy: string | null; onChanged: () => void; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<VexStatus>("not_affected");
  const [justification, setJustification] = useState<VexJustification | "">("");
  const [reason, setReason] = useState("");
  const [from, setFrom] = useState("");
  const [until, setUntil] = useState("");
  const [scope, setScope] = useState<"lineage" | "copy">("lineage");
  const { act, error, busy } = useAct(onChanged);

  function reset(next: boolean) {
    if (next) {
      setStatus("not_affected");
      setJustification("");
      setReason("");
      setFrom("");
      setUntil("");
      setScope("lineage");
    }
    setOpen(next);
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const done = await act(() =>
      suppressIssue({
        data: {
          issue: issue.issue,
          status,
          justification: status === "not_affected" && justification !== "" ? justification : null,
          reason: reason.trim() || null,
          validFrom: from || null,
          validTo: until || null,
          copy: scope === "copy" ? copy : null,
        },
      }),
    );
    if (done) setOpen(false);
  }

  const id = `statement-${issue.handle}`;
  return (
    <Dialog open={open} onOpenChange={reset}>
      <DialogTrigger asChild>{children}</DialogTrigger>
      <DialogContent className="sm:max-w-lg">
        <form onSubmit={submit} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>
              {issue.name} · {issue.displayId}
            </DialogTitle>
            <DialogDescription>
              An OpenVEX statement about this issue. Not affected and fixed suppress it; affected and under investigation leave it open with your note.
              It is recorded with who made it and when, and kept when it is replaced or withdrawn.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-2">
            <Label htmlFor={`${id}-status`}>Status</Label>
            <NativeSelect id={`${id}-status`} value={status} onChange={(event) => setStatus(event.target.value as VexStatus)}>
              {(Object.keys(VEX_STATUS_TEXT) as VexStatus[]).map((value) => (
                <option key={value} value={value}>
                  {VEX_STATUS_TEXT[value]}
                </option>
              ))}
            </NativeSelect>
          </div>
          {status === "not_affected" ? (
            <div className="grid gap-2">
              <Label htmlFor={`${id}-justification`}>Justification</Label>
              <NativeSelect id={`${id}-justification`} value={justification} onChange={(event) => setJustification(event.target.value as VexJustification | "")}>
                <option value="">None (give a reason)</option>
                {(Object.keys(JUSTIFICATION_TEXT) as VexJustification[]).map((value) => (
                  <option key={value} value={value}>
                    {JUSTIFICATION_TEXT[value]}
                  </option>
                ))}
              </NativeSelect>
            </div>
          ) : null}
          <div className="grid gap-2">
            <Label htmlFor={`${id}-reason`}>{status === "affected" ? "What is being done (required)" : "Reason"}</Label>
            <Textarea id={`${id}-reason`} value={reason} onChange={(event) => setReason(event.target.value)} maxLength={2000} rows={3} required={status === "affected"} />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="grid gap-2">
              <Label htmlFor={`${id}-from`}>In force from</Label>
              <Input id={`${id}-from`} type="date" value={from} onChange={(event) => setFrom(event.target.value)} />
              <p className="text-xs text-muted-foreground">Empty: now. Earlier is shown as backdated.</p>
            </div>
            <div className="grid gap-2">
              <Label htmlFor={`${id}-until`}>Expires</Label>
              <Input id={`${id}-until`} type="date" value={until} onChange={(event) => setUntil(event.target.value)} />
              <p className="text-xs text-muted-foreground">Empty: never.</p>
            </div>
          </div>
          {copy ? (
            <fieldset className="grid gap-1 text-sm">
              <legend className="mb-1 text-sm font-medium">Applies to</legend>
              <label className="flex items-center gap-2">
                <input type="radio" name={`${id}-scope`} checked={scope === "lineage"} onChange={() => setScope("lineage")} /> Every copy of this repository (clones
                and forks of its history)
              </label>
              <label className="flex items-center gap-2">
                <input type="radio" name={`${id}-scope`} checked={scope === "copy"} onChange={() => setScope("copy")} /> This clone only (takes precedence here)
              </label>
            </fieldset>
          ) : null}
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
              {busy ? "Saving…" : "Record statement"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Merges this issue into another issue of the same repository. */
function MergeDialog({ issue, others, onChanged, children }: { issue: DependencyIssue; others: readonly DependencyIssue[]; onChanged: () => void; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [into, setInto] = useState("");
  const [reason, setReason] = useState("");
  const { act, error, busy } = useAct(onChanged);
  const id = `merge-${issue.handle}`;
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) {
          setInto("");
          setReason("");
        }
        setOpen(next);
      }}
    >
      <DialogTrigger asChild>{children}</DialogTrigger>
      <DialogContent className="sm:max-w-lg">
        <form
          className="grid gap-4"
          onSubmit={async (event) => {
            event.preventDefault();
            if (await act(() => mergeIssues({ data: { issue: issue.issue, into, reason: reason.trim() || null } }))) setOpen(false);
          }}
        >
          <DialogHeader>
            <DialogTitle>Merge {issue.name} · {issue.displayId}</DialogTitle>
            <DialogDescription>
              It will be triaged as the issue you choose: that issue's statements cover both, and this one's occurrences show there. You can unmerge it
              later.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-2">
            <Label htmlFor={`${id}-into`}>Merge into</Label>
            <NativeSelect id={`${id}-into`} value={into} onChange={(event) => setInto(event.target.value)} required>
              <option value="" disabled>
                Choose an issue…
              </option>
              {[...others.filter((other) => other.package === issue.package), ...others.filter((other) => other.package !== issue.package)].map((other) => (
                <option key={other.issue} value={other.issue}>
                  {other.name} {other.displayId} · {other.manifest || "(no manifest)"} · {other.handle}
                </option>
              ))}
            </NativeSelect>
          </div>
          <div className="grid gap-2">
            <Label htmlFor={`${id}-reason`}>Reason</Label>
            <Textarea id={`${id}-reason`} value={reason} onChange={(event) => setReason(event.target.value)} maxLength={2000} rows={2} />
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
            <Button type="submit" disabled={busy || into === ""}>
              {busy ? "Merging…" : "Merge"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** One issue: its summary, and when opened its vulnerabilities, statement, actions and history. */
function IssueRow({ issue, copy, siblings, onChanged }: { issue: DependencyIssue; copy: string | null; siblings: readonly DependencyIssue[]; onChanged: () => void }) {
  const { act, error, busy } = useAct(onChanged);
  const others = siblings.filter((other) => other.issue !== issue.issue);
  return (
    <li className="py-2" data-testid="issue" data-state={issue.state} data-issue={issue.handle}>
      <details className="group">
        <summary className="cursor-pointer list-none [&::-webkit-details-marker]:hidden">
          <IssueSummary issue={issue} />
        </summary>
        <div className="mt-3 grid gap-3 pl-2 text-sm">
          <ul className="grid gap-1.5" aria-label="Vulnerabilities">
            {issue.vulnerabilities.map((vulnerability) => (
              <li key={vulnerability.ids[0]} className="flex items-start gap-2">
                <SeverityBadge level={vulnerability.severity.level} score={vulnerability.severity.score} />
                <VulnerabilityLabel vulnerability={vulnerability} />
              </li>
            ))}
          </ul>
          <dl className="grid grid-cols-[8rem_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
            <dt className="text-muted-foreground">Issue</dt>
            <dd className="font-mono" title={issue.issue}>
              {issue.handle}
            </dd>
            <dt className="text-muted-foreground">Package</dt>
            <dd className="font-mono break-all">
              {issue.package} {issue.ecosystem ? <span className="text-muted-foreground">({issue.ecosystem})</span> : null}
            </dd>
            <dt className="text-muted-foreground">Manifest</dt>
            <dd className="font-mono">
              {issue.manifest || "(no location in the SBOM)"}
              {issue.manifests.length > 1 ? <span className="text-muted-foreground"> (with merged issues: {issue.manifests.slice(1).map((manifest) => manifest || "no manifest").join(", ")})</span> : null}
            </dd>
            <dt className="text-muted-foreground">Licence</dt>
            <dd>{issue.licenses.length > 0 ? issue.licenses.join(", ") : "none given in the SBOM"}</dd>
            <dt className="text-muted-foreground">Where</dt>
            <dd>
              {[issue.tip ? "default-branch tip" : null, issue.tags.length > 0 ? `tags ${issue.tags.join(", ")}` : null].filter(Boolean).join("; ") || "not at the tip or any tag now"}
            </dd>
            <dt className="text-muted-foreground">First seen</dt>
            <dd>
              <RelativeTime iso={issue.firstSeen} /> (keyed by {issue.firstAdvisory})
            </dd>
          </dl>
          {issue.merged.length > 0 ? (
            <div className="grid gap-1 text-xs" data-testid="merged">
              <p className="font-medium">Merged into this issue</p>
              <ul className="grid gap-1">
                {issue.merged.map((merged) => (
                  <li key={merged.issue} className="flex flex-wrap items-center gap-2">
                    <span className="font-mono">{merged.handle}</span>
                    <span>
                      {merged.name} in <span className="font-mono">{merged.manifest || "(no manifest)"}</span>, keyed by <span className="font-mono">{merged.firstAdvisory}</span>
                    </span>
                    {issue.state !== "gone" ? (
                      <Button type="button" size="xs" variant="outline" disabled={busy} onClick={() => void act(() => unmergeIssue({ data: { issue: merged.issue, reason: null } }))}>
                        Unmerge
                      </Button>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {issue.statement ? (
            <p className="border bg-muted/40 px-3 py-2 text-xs" data-testid="statement">
              <span className="font-medium">{VEX_STATUS_TEXT[issue.statement.status]}</span>
              {issue.statement.justification ? `: ${JUSTIFICATION_TEXT[issue.statement.justification]}` : ""}
              {issue.statement.reason ? <> · “{issue.statement.reason}”</> : null} · {actorText(issue.statement.actor)}, <RelativeTime iso={issue.statement.recordedAt} /> · for{" "}
              {scopeText(issue.statement.scope, copy)}; {validText(issue.statement)}
              {issue.statement.backdated ? " (backdated)" : ""}
            </p>
          ) : null}
          {issue.state !== "gone" ? (
            <div className="flex flex-wrap gap-2">
              <StatementDialog issue={issue} copy={copy} onChanged={onChanged}>
                <Button type="button" size="xs" variant="outline">
                  {issue.statement ? "Change statement…" : "Suppress or note…"}
                </Button>
              </StatementDialog>
              {issue.statement ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void act(() => withdrawIssueStatement({ data: { issue: issue.issue, copy: issue.statement!.scope === "lineage" ? null : issue.statement!.scope, reason: null } }))}
                >
                  {issue.suppressed ? "Unsuppress" : "Withdraw statement"}
                </Button>
              ) : null}
              {others.length > 0 ? (
                <MergeDialog issue={issue} others={others} onChanged={onChanged}>
                  <Button type="button" size="xs" variant="outline">
                    Merge into…
                  </Button>
                </MergeDialog>
              ) : null}
              {issue.splittable.map((advisory) => (
                <Button
                  key={advisory}
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={busy}
                  title="Move this advisory's occurrences into an issue of their own"
                  onClick={() => void act(() => splitIssueByAdvisory({ data: { issue: issue.issue, advisory, reason: null } }))}
                >
                  Split off {advisory}
                </Button>
              ))}
            </div>
          ) : null}
          {error ? (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          ) : null}
          <History events={issue.history} copy={copy} />
        </div>
      </details>
    </li>
  );
}

function IssueGroup({ title, issues, copy, siblings, onChanged, open = false, empty }: {
  title: string;
  issues: readonly DependencyIssue[];
  copy: string | null;
  siblings: readonly DependencyIssue[];
  onChanged: () => void;
  open?: boolean;
  empty?: string;
}) {
  if (issues.length === 0 && !empty) return null;
  const list =
    issues.length === 0 ? (
      <p className="border-y py-4 text-center text-sm text-muted-foreground">{empty}</p>
    ) : (
      <ul className="divide-y border-y" aria-label={title}>
        {issues.map((issue) => (
          <IssueRow key={issue.issue} issue={issue} copy={copy} siblings={siblings} onChanged={onChanged} />
        ))}
      </ul>
    );
  if (open) {
    return (
      <div className="grid gap-1">
        <h4 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
          {title} ({issues.length})
        </h4>
        {list}
      </div>
    );
  }
  return (
    <details className="grid gap-1">
      <summary className="cursor-pointer text-xs font-medium tracking-wide text-muted-foreground uppercase">
        {title} ({issues.length})
      </summary>
      <div className="mt-1">{list}</div>
    </details>
  );
}

/** Records or withdraws a correction to two advisories' aliases. */
function AliasCorrection({ onChanged }: { onChanged: () => void }) {
  const [a, setA] = useState("");
  const [b, setB] = useState("");
  const [kind, setKind] = useState<"same" | "different" | "withdraw">("different");
  const [reason, setReason] = useState("");
  const { act, error, busy } = useAct(onChanged);
  return (
    <details className="text-sm">
      <summary className="cursor-pointer text-xs font-medium tracking-wide text-muted-foreground uppercase">Correct advisory aliases</summary>
      <form
        className="mt-2 grid gap-2"
        onSubmit={async (event) => {
          event.preventDefault();
          if (await act(() => correctAdvisoryAliases({ data: { a, b, kind, reason: reason.trim() || null } }))) {
            setA("");
            setB("");
            setReason("");
          }
        }}
      >
        <p className="text-xs text-muted-foreground">
          When the advisory feed joins two advisories that are different vulnerabilities (or misses that two are the same), record it here. It applies to
          every repository, ahead of the feed's aliases.
        </p>
        <div className="flex flex-wrap items-end gap-2">
          <Input aria-label="First advisory id" placeholder="GHSA-…" value={a} onChange={(event) => setA(event.target.value)} className="w-44 font-mono" required />
          <NativeSelect aria-label="Correction" value={kind} onChange={(event) => setKind(event.target.value as typeof kind)} className="w-48">
            <option value="different">are different</option>
            <option value="same">are the same</option>
            <option value="withdraw">(withdraw a correction)</option>
          </NativeSelect>
          <Input aria-label="Second advisory id" placeholder="CVE-…" value={b} onChange={(event) => setB(event.target.value)} className="w-44 font-mono" required />
        </div>
        <Input aria-label="Reason" placeholder="Reason (optional)" value={reason} onChange={(event) => setReason(event.target.value)} maxLength={2000} />
        <div>
          <Button type="submit" size="sm" variant="outline" disabled={busy}>
            Record
          </Button>
        </div>
        {error ? (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        ) : null}
      </form>
    </details>
  );
}

/**
 * Why the open issues are not known, when the default-branch tip has no match run: "no open issues" would claim a
 * commit nobody matched is clean.
 */
const TIP_NOT_KNOWN: Partial<Record<CommitState, string>> = {
  "not-scanned": "the default-branch tip has not been scanned yet",
  scanning: "the default-branch tip is being scanned",
  "scan-failed": "scanning the default-branch tip failed",
  "not-matched": "the default-branch tip has not been matched against advisories yet",
  "match-failed": "matching the default-branch tip against advisories failed",
};

/** A repository's issues on its Security tab: open, suppressed, tags only and gone, with history and triage. */
export function RepoIssues({
  view,
  copy,
  tipState = null,
  onChanged,
}: {
  view: CopyIssues;
  copy: string | null;
  /** The default-branch tip's state, when the repository has one. */
  tipState?: CommitState | null;
  onChanged: () => void;
}) {
  const open = view.issues.filter((issue) => issue.state === "open");
  const notKnown = tipState ? TIP_NOT_KNOWN[tipState] : undefined;
  const suppressed = view.issues.filter((issue) => issue.state === "suppressed");
  const tagsOnly = view.issues.filter((issue) => issue.state === "tags-only");
  const siblings = view.issues;
  return (
    <section className="grid gap-4" aria-labelledby="issues-heading" data-testid="repo-issues">
      <div>
        <h3 id="issues-heading" className="text-base font-semibold">
          Dependency issues
        </h3>
        <p className="text-sm text-muted-foreground">
          One per manifest, package and vulnerability. Open means at the default-branch tip and not suppressed; suppressions cover every copy of this
          repository unless made for this clone only. Age counts from when gitlib first found it.
        </p>
      </div>
      {view.unsorted > 0 ? (
        <p role="status" className="inline-flex items-start gap-2 border bg-muted/40 px-3 py-2 text-xs">
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          {view.unsorted} {view.unsorted === 1 ? "finding is" : "findings are"} not sorted into issues yet. They will be in a moment; reload to see them.
        </p>
      ) : null}
      <IssueGroup
        title="Open"
        issues={open}
        copy={copy}
        siblings={siblings}
        onChanged={onChanged}
        open
        empty={notKnown ? `Not known: ${notKnown}. See Scans below.` : "No open dependency issues at the default-branch tip."}
      />
      <IssueGroup title="Suppressed" issues={suppressed} copy={copy} siblings={siblings} onChanged={onChanged} />
      <IssueGroup title="Only in tags" issues={tagsOnly} copy={copy} siblings={siblings} onChanged={onChanged} />
      <IssueGroup title="No longer found" issues={view.gone} copy={copy} siblings={siblings} onChanged={onChanged} />
      {view.log.length > 0 ? (
        <details className="text-sm" data-testid="triage-log">
          <summary className="cursor-pointer text-xs font-medium tracking-wide text-muted-foreground uppercase">Triage history ({view.log.length})</summary>
          <ol className="mt-2 grid gap-1 border-l pl-3 text-xs">
            {view.log.map((event, index) => (
              <li key={index} className="text-muted-foreground">
                <RelativeTime iso={event.at} /> · <EventText event={event} copy={copy} />
              </li>
            ))}
          </ol>
        </details>
      ) : null}
      <AliasCorrection onChanged={onChanged} />
    </section>
  );
}

const KIND_TEXT: Record<string, string> = { dependency: "Dependencies", secret: "Secrets", code: "Code", infrastructure: "Infrastructure" };

/** The Security page's open issues: counts by kind and severity, then each open issue with where it is. */
export function OpenIssues({ overview }: { overview: IssueOverview }) {
  const levels = SEVERITY_ORDER.filter((level) => overview.kinds.some((kind) => kind.open[level] > 0));
  return (
    <section className="grid gap-3" aria-labelledby="open-issues-heading" data-testid="open-issues">
      <div>
        <h2 id="open-issues-heading" className="text-lg font-semibold tracking-tight">
          Open issues
        </h2>
        <p className="text-sm text-muted-foreground">
          At each watched repository's default-branch tip, not suppressed. Triage them on each repository's Security tab.
          {overview.kinds.some((kind) => kind.kind === "secret") ? " Secrets count anywhere in a watched repository's history until rotated, and are listed under Committed secrets." : ""}
          {overview.suppressed > 0 || overview.tagsOnly > 0
            ? ` ${[overview.suppressed > 0 ? `${overview.suppressed} suppressed` : null, overview.tagsOnly > 0 ? `${overview.tagsOnly} only in tags` : null].filter(Boolean).join(", ")}.`
            : ""}
        </p>
      </div>
      {overview.unsorted > 0 ? (
        <p role="status" className="text-xs text-muted-foreground">
          {overview.unsorted} {overview.unsorted === 1 ? "finding is" : "findings are"} not sorted into issues yet; they will be in a moment.
        </p>
      ) : null}
      {overview.kinds.length > 0 ? (
        <table className="w-full max-w-xl text-sm" aria-label="Open issues by kind and severity">
          <thead>
            <tr className="text-left text-xs text-muted-foreground">
              <th className="py-1 font-medium">Kind</th>
              {levels.map((level) => (
                <th key={level} className="py-1 font-medium">
                  {severityLabel(level)}
                </th>
              ))}
              <th className="py-1 font-medium">Open</th>
              <th className="py-1 font-medium">Suppressed</th>
            </tr>
          </thead>
          <tbody>
            {overview.kinds.map((kind) => (
              <tr key={kind.kind} className="border-t">
                <td className="py-1">{KIND_TEXT[kind.kind] ?? kind.kind}</td>
                {levels.map((level: SeverityLevel) => (
                  <td key={level} className="py-1 tabular-nums">
                    {kind.open[level] > 0 ? <SeverityBadge level={level} /> : null} {kind.open[level] || ""}
                  </td>
                ))}
                <td className="py-1 font-medium tabular-nums">{kind.total}</td>
                <td className="py-1 tabular-nums">{kind.suppressed}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      {overview.open.length === 0 ? (
        <p className="border-y py-6 text-center text-sm text-muted-foreground">No open dependency issues at any watched default-branch tip.</p>
      ) : (
        <ul className="divide-y border-y" aria-label="Open issues">
          {overview.open.map((issue: OverviewIssue) => (
            <li key={issue.issue} className="grid gap-1 py-2 sm:grid-cols-[minmax(0,1fr)_12rem] sm:gap-4" data-testid="issue" data-issue={issue.handle}>
              <IssueSummary issue={issue} />
              <p className="flex flex-wrap gap-x-2 text-xs">
                {issue.repos.map((repo) => (
                  <Link key={repo.copy} to="/repos/$" params={{ _splat: repo.path }} search={{ tab: "security" }} className="font-mono hover:underline">
                    {repo.path}
                  </Link>
                ))}
              </p>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
