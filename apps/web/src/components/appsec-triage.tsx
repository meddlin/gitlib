import { useEffect, useState, type ReactNode } from "react";
import type { IssueStatement, RotationStatus, TriageEvent, VexJustification, VexStatus } from "@gitlib/appsec";
import { Badge } from "#/components/ui/badge";
import { Button } from "#/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "#/components/ui/dialog";
import { Input } from "#/components/ui/input";
import { Label } from "#/components/ui/label";
import { NativeSelect } from "#/components/ui/native-select";
import { Textarea } from "#/components/ui/textarea";
import { RelativeTime } from "#/components/relative-time";
import { suppressIssue } from "#/server/appsec-issues";

// Triage that is the same for every kind of issue (dependency, code, infrastructure): OpenVEX statements and the dialog
// that records them, who did what and when, the history list, and an issue's age. Types only from @gitlib/appsec.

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

export const handle = (issue: string) => issue.slice(0, 12);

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
export function IssueAge({ issue, prefix = "open" }: { issue: { firstSeen: string }; prefix?: string }) {
  const now = useNow();
  return (
    <span className="text-xs whitespace-nowrap text-muted-foreground" title={`First seen ${issue.firstSeen.slice(0, 16).replace("T", " ")} UTC`}>
      {now === null ? `first seen ${issue.firstSeen.slice(0, 10)}` : `${prefix} ${ageText(issue.firstSeen, now)}`}
    </span>
  );
}

export function StatementBadge({ statement }: { statement: IssueStatement }) {
  const closes = statement.status === "not_affected" || statement.status === "fixed";
  return (
    <Badge variant={closes ? "secondary" : "outline"} title={statement.justification ? JUSTIFICATION_TEXT[statement.justification] : undefined}>
      {VEX_STATUS_TEXT[statement.status]}
    </Badge>
  );
}

export function scopeText(scope: string, copy: string | null): string {
  if (scope === "lineage") return "every copy of this repository";
  return scope === copy ? "this clone only" : `one other clone (${scope.slice(0, 14)}…)`;
}

export function validText(statement: IssueStatement): ReactNode {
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
export function EventText({ event, copy }: { event: TriageEvent; copy: string | null }) {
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

export type Act = (work: () => Promise<{ ok: true } | { ok: false; error: string }>) => Promise<boolean>;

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
export function StatementDialog({
  issue,
  title,
  copy,
  onChanged,
  children,
}: {
  issue: { issue: string; handle: string };
  /** What the dialog's heading calls the issue. */
  title: ReactNode;
  copy: string | null;
  onChanged: () => void;
  children: ReactNode;
}) {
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
            <DialogTitle>{title}</DialogTitle>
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
              <label className="flex items-center gap-2" htmlFor={`${id}-scope-lineage`}>
                <input
                  type="radio"
                  id={`${id}-scope-lineage`}
                  name={`${id}-scope`}
                  value="lineage"
                  checked={scope === "lineage"}
                  onChange={() => setScope("lineage")}
                />{" "}
                Every copy of this repository (clones and forks of its history)
              </label>
              <label className="flex items-center gap-2" htmlFor={`${id}-scope-copy`}>
                <input type="radio" id={`${id}-scope-copy`} name={`${id}-scope`} value="copy" checked={scope === "copy"} onChange={() => setScope("copy")} /> This
                clone only (takes precedence here)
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
