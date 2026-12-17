import { TriangleAlert } from "lucide-react";
import { useState, type ReactNode } from "react";
import type { CopyFindingIssues, FindingIssue, FindingKind } from "@gitlib/appsec";
import { Badge } from "#/components/ui/badge";
import { Button } from "#/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "#/components/ui/dialog";
import { Label } from "#/components/ui/label";
import { NativeSelect } from "#/components/ui/native-select";
import { Textarea } from "#/components/ui/textarea";
import { RelativeTime } from "#/components/relative-time";
import { SeverityBadge } from "#/components/appsec-findings";
import { actorText, History, IssueAge, JUSTIFICATION_TEXT, scopeText, StatementBadge, StatementDialog, useAct, validText, VEX_STATUS_TEXT } from "#/components/appsec-triage";
import { mergeIssues, unmergeIssue, withdrawIssueStatement } from "#/server/appsec-issues";

// Code issues (E9) and infrastructure issues (E10) on a repository's Security tab and the Security page: where each
// rule matched, how severe the scanner says it is, and the same triage as dependency issues (OpenVEX statements,
// merging, history). gitlib never stores the code a finding matched, so none is shown: open the file at the line.
// Types only from @gitlib/appsec.

export const FINDING_KIND_TEXT: Record<FindingKind, { title: string; one: string; about: string }> = {
  code: {
    title: "Code issues",
    one: "code issue",
    about:
      "Opengrep with GitLab's SAST rules, on a clean copy of each commit. One per rule, file and matched code: a finding that moves within its file, or whose file is renamed, keeps its issue.",
  },
  infrastructure: {
    title: "Infrastructure issues",
    one: "infrastructure issue",
    about:
      "Trivy's checks on Dockerfiles, Kubernetes, Terraform and other configuration, and gitlib's own checks on Compose files. One per file, check and resource.",
  },
};

const lineText = (location: { file: string; startLine: number | null; endLine: number | null }): string =>
  location.startLine === null || location.startLine === 0
    ? location.file
    : location.endLine !== null && location.endLine > location.startLine
      ? `${location.file}:${location.startLine}-${location.endLine}`
      : `${location.file}:${location.startLine}`;

/** The one-line summary of a code or infrastructure issue. */
export function FindingSummary({ issue }: { issue: FindingIssue }) {
  const where = issue.locations[0] ?? { file: issue.file, startLine: null, endLine: null };
  return (
    <span className="grid gap-1">
      <span className="flex flex-wrap items-center gap-2">
        <SeverityBadge level={issue.severity.level} />
        <span className="text-sm font-medium">{issue.title}</span>
        {issue.statement ? <StatementBadge statement={issue.statement} /> : null}
        {issue.state === "tags-only" ? <Badge variant="outline">Only in tags: {issue.tags.join(", ")}</Badge> : null}
        {issue.mergedFrom.length > 0 ? <Badge variant="outline">{issue.mergedFrom.length + 1} merged</Badge> : null}
      </span>
      <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="font-mono text-xs break-all">{lineText(where)}</span>
        {issue.locations.length > 1 ? <span className="text-xs text-muted-foreground">and {issue.locations.length - 1} more</span> : null}
        {issue.resource ? <span className="font-mono text-xs text-muted-foreground">{issue.resource}</span> : null}
        <span className="font-mono text-xs text-muted-foreground" title={`Rule ${issue.rules.join(", ")} (${issue.scanner})`}>
          {issue.rules[0] ?? issue.rule}
        </span>
        {issue.state === "gone" ? <IssueAge issue={issue} prefix="first seen" /> : <IssueAge issue={issue} />}
      </span>
    </span>
  );
}

/** Merges this issue into another of the same kind and repository. */
function MergeDialog({ issue, others, onChanged, children }: { issue: FindingIssue; others: readonly FindingIssue[]; onChanged: () => void; children: ReactNode }) {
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
            <DialogTitle>Merge {issue.title}</DialogTitle>
            <DialogDescription>
              It will be triaged as the issue you choose: that issue's statements cover both. Use it when gitlib took one finding for two (code that
              changed as it moved, say). You can unmerge it later.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-2">
            <Label htmlFor={`${id}-into`}>Merge into</Label>
            <NativeSelect id={`${id}-into`} value={into} onChange={(event) => setInto(event.target.value)} required>
              <option value="" disabled>
                Choose an issue…
              </option>
              {[...others.filter((other) => other.rule === issue.rule), ...others.filter((other) => other.rule !== issue.rule)].map((other) => (
                <option key={other.issue} value={other.issue}>
                  {other.title} · {lineText(other.locations[0] ?? { file: other.file, startLine: null, endLine: null })} · {other.handle}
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

/** One issue: its summary, and when opened where it is, its rule, its statement, actions and history. */
function FindingRow({ issue, copy, siblings, onChanged }: { issue: FindingIssue; copy: string | null; siblings: readonly FindingIssue[]; onChanged: () => void }) {
  const { act, error, busy } = useAct(onChanged);
  const others = siblings.filter((other) => other.issue !== issue.issue);
  return (
    <li className="py-2" data-testid="finding-issue" data-kind={issue.kind} data-state={issue.state} data-issue={issue.handle}>
      <details className="group">
        <summary className="cursor-pointer list-none [&::-webkit-details-marker]:hidden">
          <FindingSummary issue={issue} />
        </summary>
        <div className="mt-3 grid gap-3 pl-2 text-sm">
          {issue.description ? <p className="text-xs text-muted-foreground">{issue.description}</p> : null}
          <dl className="grid grid-cols-[8rem_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
            <dt className="text-muted-foreground">Issue</dt>
            <dd className="font-mono" title={issue.issue}>
              {issue.handle}
            </dd>
            <dt className="text-muted-foreground">Rule</dt>
            <dd className="font-mono break-all">
              {issue.rules.join(", ") || issue.rule} <span className="text-muted-foreground">({issue.scanner})</span>
              {issue.rules.length > 0 && !issue.rules.includes(issue.rule) ? <span className="text-muted-foreground"> · first found as {issue.rule}</span> : null}
            </dd>
            {issue.type ? (
              <>
                <dt className="text-muted-foreground">Configuration</dt>
                <dd>{issue.type}</dd>
              </>
            ) : null}
            {issue.cwe.length > 0 || issue.owasp.length > 0 ? (
              <>
                <dt className="text-muted-foreground">Weakness</dt>
                <dd>
                  {issue.cwe.map((cwe) => (
                    <a key={cwe} className="mr-2 font-mono underline" href={`https://cwe.mitre.org/data/definitions/${cwe.replace(/^CWE-/, "")}.html`} target="_blank" rel="noreferrer">
                      {cwe}
                    </a>
                  ))}
                  {issue.owasp.length > 0 ? <span className="text-muted-foreground">{issue.owasp.join("; ")}</span> : null}
                </dd>
              </>
            ) : null}
            <dt className="text-muted-foreground">{issue.locations.length > 1 ? "Locations" : "Location"}</dt>
            <dd className="grid gap-0.5 font-mono break-all">
              {issue.locations.length > 0 ? issue.locations.map((location) => <span key={lineText(location)}>{lineText(location)}</span>) : <span>{issue.file}</span>}
              {issue.firstFile !== issue.file ? <span className="font-sans text-muted-foreground">first found in {issue.firstFile}</span> : null}
            </dd>
            {issue.resource ? (
              <>
                <dt className="text-muted-foreground">Resource</dt>
                <dd className="font-mono">{issue.resource}</dd>
              </>
            ) : null}
            <dt className="text-muted-foreground">Where</dt>
            <dd>
              {[issue.tip ? "default-branch tip" : null, issue.tags.length > 0 ? `tags ${issue.tags.join(", ")}` : null].filter(Boolean).join("; ") || "not at the tip or any tag now"}
            </dd>
            <dt className="text-muted-foreground">First seen</dt>
            <dd>
              <RelativeTime iso={issue.firstSeen} />
            </dd>
            {issue.references.length > 0 ? (
              <>
                <dt className="text-muted-foreground">Read more</dt>
                <dd className="grid gap-0.5">
                  {issue.references.slice(0, 4).map((url) => (
                    <a key={url} href={url} target="_blank" rel="noreferrer" className="break-all underline">
                      {url}
                    </a>
                  ))}
                </dd>
              </>
            ) : null}
          </dl>
          {issue.merged.length > 0 ? (
            <div className="grid gap-1 text-xs" data-testid="merged">
              <p className="font-medium">Merged into this issue</p>
              <ul className="grid gap-1">
                {issue.merged.map((merged) => (
                  <li key={merged.issue} className="flex flex-wrap items-center gap-2">
                    <span className="font-mono">{merged.handle}</span>
                    <span>
                      <span className="font-mono">{merged.rule}</span> in <span className="font-mono">{merged.file}</span>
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
              <StatementDialog issue={issue} title={issue.title} copy={copy} onChanged={onChanged}>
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

function Group({ title, issues, copy, siblings, onChanged, open = false, empty }: {
  title: string;
  issues: readonly FindingIssue[];
  copy: string | null;
  siblings: readonly FindingIssue[];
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
          <FindingRow key={issue.issue} issue={issue} copy={copy} siblings={siblings} onChanged={onChanged} />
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

/** A repository's code (or infrastructure) issues on its Security tab: open, suppressed, tags only and gone. */
export function RepoFindingIssues({ view, copy, onChanged }: { view: CopyFindingIssues; copy: string | null; onChanged: () => void }) {
  const text = FINDING_KIND_TEXT[view.kind];
  const open = view.issues.filter((issue) => issue.state === "open");
  const suppressed = view.issues.filter((issue) => issue.state === "suppressed");
  const tagsOnly = view.issues.filter((issue) => issue.state === "tags-only");
  const id = `${view.kind}-issues-heading`;
  return (
    <section className="grid gap-4" aria-labelledby={id} data-testid={`repo-${view.kind}-issues`}>
      <div>
        <h3 id={id} className="text-base font-semibold">
          {text.title}
        </h3>
        <p className="text-sm text-muted-foreground">{text.about} Open means at the default-branch tip and not suppressed.</p>
      </div>
      {view.unsorted > 0 ? (
        <p role="status" className="inline-flex items-start gap-2 border bg-muted/40 px-3 py-2 text-xs">
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          {view.unsorted} {view.unsorted === 1 ? "finding is" : "findings are"} not sorted into issues yet. They will be in a moment; reload to see them.
        </p>
      ) : null}
      <Group title="Open" issues={open} copy={copy} siblings={view.issues} onChanged={onChanged} open empty={`No open ${text.one}s at the default-branch tip.`} />
      <Group title="Suppressed" issues={suppressed} copy={copy} siblings={view.issues} onChanged={onChanged} />
      <Group title="Only in tags" issues={tagsOnly} copy={copy} siblings={view.issues} onChanged={onChanged} />
      <Group title="No longer found" issues={view.gone} copy={copy} siblings={view.issues} onChanged={onChanged} />
    </section>
  );
}
