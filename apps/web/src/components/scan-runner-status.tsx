import { useEffect, useState } from "react";
import { Button } from "#/components/ui/button";
import { cn } from "#/lib/utils";
import { getScanRunnerStatus, type ScanRunnerStatusView } from "#/server/scan-runner";

const code = "rounded bg-muted px-1 font-mono text-[0.85em]";

/**
 * Whether the scan runner (the container that runs the appsec scanners) answers. Rendered only while appsec is on;
 * it asks the server once when shown, and again on "Check again".
 */
export function ScanRunnerStatus() {
  const [status, setStatus] = useState<ScanRunnerStatusView | null>(null);
  const [checking, setChecking] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const check = () => {
    setChecking(true);
    setError(null);
    getScanRunnerStatus()
      .then(setStatus, () => setError("Could not check the scan runner. See the server log."))
      .finally(() => setChecking(false));
  };

  useEffect(check, []);

  return (
    <div className="flex flex-col gap-2 rounded-xl border bg-card px-4 py-3 text-card-foreground">
      <div className="flex items-center justify-between gap-4">
        <div id="scan-runner-label" className="text-sm font-medium">
          Scan runner
        </div>
        <Button variant="outline" size="xs" onClick={check} disabled={checking}>
          {checking ? "Checking…" : "Check again"}
        </Button>
      </div>
      <ScanRunnerStatusDetails status={status} checking={checking} error={error} />
    </div>
  );
}

/** The status in words; separate from the fetching so each state can be rendered on its own. */
export function ScanRunnerStatusDetails({ status, checking, error }: { status: ScanRunnerStatusView | null; checking: boolean; error: string | null }) {
  if (error) {
    return (
      <p role="alert" className="text-xs text-destructive">
        {error}
      </p>
    );
  }
  if (!status) {
    return <p className="text-xs text-muted-foreground">{checking ? "Checking whether the scan runner answers…" : "Not checked yet."}</p>;
  }

  const where = status.urlFromEnv ? (
    <>
      {" "}
      (set by <code className={code}>GITLIB_SCAN_RUNNER_URL</code>)
    </>
  ) : null;

  if (!status.reachable) {
    return (
      <div className="flex flex-col gap-1 text-xs">
        <p className="flex items-start gap-2" aria-live="polite">
          <Dot ok={false} />
          <span>
            <span className="font-medium text-red-700 dark:text-red-400">Not reachable.</span> {status.error}
            {status.urlFromEnv ? (
              <>
                {" "}
                The address comes from <code className={code}>GITLIB_SCAN_RUNNER_URL</code>.
              </>
            ) : null}
          </span>
        </p>
        <p className="text-muted-foreground">
          Scans can't run until it is. It only starts with the <code className={code}>appsec</code> Compose profile: put{" "}
          <code className={code}>COMPOSE_PROFILES=appsec</code> in <code className={code}>.env</code>, then run{" "}
          <code className={code}>docker compose up -d --build scan-runner</code>. See docs/runbook.md, "Appsec scan runner".
        </p>
      </div>
    );
  }

  const tools = status.tools;
  const versions = tools
    ? [
        ["Syft", tools.syft],
        ["OSV-Scanner", tools.osvScanner],
        ["Opengrep", tools.opengrep ?? null],
        ["Trivy", tools.trivy ?? null],
        ["Gitleaks", tools.gitleaks ?? null],
        ["git", tools.git],
      ]
        .filter((entry): entry is [string, string] => entry[1] !== null)
        .map(([name, version]) => `${name} ${version}`)
        .join(", ")
    : "";
  return (
    <div className="flex flex-col gap-1 text-xs">
      <p className="flex items-start gap-2" aria-live="polite">
        <Dot ok />
        <span>
          <span className="font-medium text-emerald-700 dark:text-emerald-400">Reachable</span> at{" "}
          <code className={code}>{status.url}</code>
          {where}.{versions ? ` ${versions}.` : null}
        </span>
      </p>
      {status.osv ? <p className="text-muted-foreground">{queueAndSnapshots(status, status.osv)}</p> : null}
      {status.codeRules ? <p className="text-muted-foreground">Code rules: {status.codeRules}.</p> : null}
      {status.composeRules ? <p className="text-muted-foreground">Compose rules: {status.composeRules}; other configuration: Trivy's built-in checks.</p> : null}
      {status.secretKey ? <p className="text-muted-foreground">{secretKeyText(status.secretKey)}</p> : null}
      {status.reachable
        ? status.unmatchable.map(({ ecosystem, why }) => (
            <p key={ecosystem} className="text-muted-foreground" data-testid="unmatchable-ecosystem">
              <span className="font-medium text-foreground">{`${ecosystem} is never checked:`}</span>{" "}
              {`${why}. Keep them up to date some other way, such as Dependabot version updates.`}
            </p>
          ))
        : null}
      {status.problems.length > 0 ? (
        <ul className="list-disc pl-5 text-amber-700 dark:text-amber-400">
          {status.problems.map((problem) => (
            <li key={problem}>{problem}</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function queueAndSnapshots(status: ScanRunnerStatusView, osv: NonNullable<ScanRunnerStatusView["osv"]>): string {
  const snapshots = `OSV databases: ${osv.ready} of ${osv.total} ecosystem${osv.total === 1 ? "" : "s"} downloaded${osv.refreshing ? ", refreshing now" : ""}.`;
  const waiting = status.queued > 0 ? `${status.queued} waiting` : "";
  const queue = status.running
    ? `Running job ${status.running}${waiting ? `, ${waiting}` : ""}.`
    : waiting
      ? `No job running, ${waiting}.`
      : "No job running.";
  return `${snapshots} ${queue}`;
}

function secretKeyText(key: NonNullable<ScanRunnerStatusView["secretKey"]>): string {
  if (key.gitlib === null) return "Secret-hashing key: not made yet; the first secret scan makes it.";
  if (key.runner === key.gitlib) return `Secret-hashing key ${key.gitlib}: the runner reads the same key.`;
  return `Secret-hashing key ${key.gitlib}: the runner reads ${key.runner === null ? "none" : `another (${key.runner})`}.`;
}

function Dot({ ok }: { ok: boolean }) {
  return <span aria-hidden className={cn("mt-1 inline-block size-2 shrink-0 rounded-full", ok ? "bg-emerald-500" : "bg-red-500")} />;
}
