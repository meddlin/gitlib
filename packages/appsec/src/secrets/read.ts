// What the Security pages and `gitlib appsec issues` read about secrets (E7 steps 1–2 for E8): one issue per secret,
// where it was committed in each watched repository, its rotation status and history, and whether the history has been
// scanned. Nothing here can return a secret's value or the code around it: none is stored.
//
// - A secret issue is **open** while its rotation status does not close it (not rotated, or rotation in progress) and it
//   was committed in a watched repository's history; **closed** once rotated or marked not a secret; **not watched**
//   when none of the repositories it was found in is watched now. A secret stays in history once committed, so unlike
//   a dependency issue it is not "gone" when the code changes.
// - A merged issue shows as the issue it was merged into, whose rotation status covers both.

import type { AppsecDatabase } from "../db/database.js";
import { copyLineages, localCopies, readerOf, watchedCopies } from "../identities/read.js";
import type { IdentityContext } from "../identities/sync.js";
import { issueHandle } from "../issues/keys.js";
import { readingNow, triageHistory, type TriageEvent } from "../issues/read.js";
import { linksOf } from "../issues/sorting.js";
import { canonicalIssue, currentMerges, issuesByKey } from "../issues/triage.js";
import { secretOccurrences, type RecordedSecretOccurrence, type SecretIssueParts } from "./findings.js";
import { secretKeyState, type SecretKeyState } from "./key.js";
import { currentRotations, type SecretRotation } from "./rotation.js";
import { secretScanAttemptsOf, scannedHeads, type SecretScanAttempt } from "./scan.js";
import { CLOSING_ROTATION_STATUSES, type RotationStatus } from "./schema.js";

export type SecretIssueState = "open" | "closed" | "not-watched";

/** One place a secret was committed. */
export interface SecretPlace {
  lineage: string;
  /** A watched copy of that lineage and where it is, or null when none is watched now. */
  copy: string | null;
  path: string | null;
  commit: string;
  file: string;
  line: number;
  endLine: number;
  column: number;
  /** The commit's date as Gitleaks gave it, for showing only. */
  commitDate: string | null;
  /** When gitlib recorded it. */
  foundAt: string;
}

export interface SecretIssue {
  issue: string;
  handle: string;
  kind: "secret";
  /** The Gitleaks rule that found it, e.g. github-pat, and what that rule looks for. */
  rule: string;
  description: string | null;
  /** When gitlib first recorded it. Its age counts from here. */
  firstSeen: string;
  /** The id of the key its hash was made with. */
  keyId: string | null;
  /** Its rotation status now: `not_rotated` until someone sets one. */
  status: RotationStatus;
  /** The status as set, with who, when and why; null when nobody has set one. */
  rotation: SecretRotation | null;
  state: SecretIssueState;
  /** Every place it was committed, the given repository's first, then oldest found first (at most 200). */
  places: SecretPlace[];
  /** How many places in all. */
  occurrences: number;
  /** The watched repositories it was committed in. */
  repos: { copy: string; path: string }[];
  /** Issues merged into this one. */
  mergedFrom: string[];
  /** What happened to it, oldest first: first seen, rotation statuses, merges. Empty unless asked for. */
  history: TriageEvent[];
}

const MAX_PLACES = 200;
const STATE_ORDER: Record<SecretIssueState, number> = { open: 0, closed: 1, "not-watched": 2 };
const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

interface Built {
  issues: SecretIssue[];
  /** Recorded occurrences with no current link (sorted by older rules, or written by a sort that failed). */
  unsorted: number;
}

/** Secret issues, optionally only those committed in `lineage`, most pressing first (open, then oldest). */
function buildSecretIssues(db: AppsecDatabase, options: { lineage?: string | null; history?: boolean; preferCopy?: string | null } = {}): Built {
  const read = readerOf(db);
  const lineages = copyLineages(read);
  const paths = localCopies(read);
  // Watched copies by lineage, in key order, so a place names the same copy every time.
  const watched = new Map<string, { copy: string; path: string }[]>();
  for (const copy of [...watchedCopies(read).keys()].sort(compareText)) {
    const lineage = lineages.get(copy)?.lineage_root;
    if (!lineage) continue;
    watched.set(lineage, [...(watched.get(lineage) ?? []), { copy, path: paths.get(copy)?.path ?? copy }]);
  }

  const occurrences = secretOccurrences(db);
  const links = linksOf(db, occurrences.map((occurrence) => occurrence.key));
  const merges = currentMerges(db);
  const byIssue = new Map<string, RecordedSecretOccurrence[]>();
  let unsorted = 0;
  for (const occurrence of occurrences) {
    const link = links.get(occurrence.key);
    if (!link) {
      unsorted++;
      continue;
    }
    const issue = canonicalIssue(merges, link.issue);
    byIssue.set(issue, [...(byIssue.get(issue) ?? []), occurrence]);
  }
  const wanted = [...byIssue].filter(([, found]) => options.lineage === undefined || found.some((occurrence) => occurrence.lineage === options.lineage));

  const mergedFrom = new Map<string, string[]>();
  for (const [issue] of merges) {
    const target = canonicalIssue(merges, issue);
    mergedFrom.set(target, [...(mergedFrom.get(target) ?? []), issue]);
  }
  const keys = wanted.map(([issue]) => issue);
  const records = issuesByKey(db, keys);
  const rotations = currentRotations(db, keys);
  const history = options.history ? triageHistory(db, keys.flatMap((issue) => [issue, ...(mergedFrom.get(issue) ?? [])])) : [];
  const preferLineage = options.preferCopy ? lineages.get(options.preferCopy)?.lineage_root : undefined;

  const issues = wanted.flatMap(([issue, found]): SecretIssue[] => {
    const record = records.get(issue);
    if (!record || record.kind !== "secret") return [];
    const parts = record.parts as unknown as SecretIssueParts;
    const rotation = rotations.get(issue) ?? null;
    const status = rotation?.status ?? "not_rotated";
    const repos = [...new Map(found.flatMap((occurrence) => watched.get(occurrence.lineage) ?? []).map((repo) => [repo.copy, repo])).values()];
    const state: SecretIssueState = CLOSING_ROTATION_STATUSES.includes(status) ? "closed" : repos.length > 0 ? "open" : "not-watched";
    const ordered = [...found].sort(
      (a, b) =>
        Number(b.lineage === preferLineage) - Number(a.lineage === preferLineage) ||
        compareText(a.recordedAt, b.recordedAt) ||
        compareText(a.file, b.file) ||
        a.startLine - b.startLine,
    );
    const own = new Set([issue, ...(mergedFrom.get(issue) ?? [])]);
    return [
      {
        issue,
        handle: issueHandle(issue),
        kind: "secret",
        rule: parts.rule,
        description: found[0]?.description ?? null,
        firstSeen: record.recordedAt,
        keyId: found[0]?.keyId ?? null,
        status,
        rotation,
        state,
        places: ordered.slice(0, MAX_PLACES).map((occurrence) => {
          // Named by the copy asked about when it has this history, else the copy it was read through if that is still
          // watched, else any watched copy of the lineage.
          const copies = watched.get(occurrence.lineage) ?? [];
          const where =
            (occurrence.lineage === preferLineage ? copies.find((entry) => entry.copy === options.preferCopy) : undefined) ??
            copies.find((entry) => entry.copy === occurrence.copy) ??
            copies[0] ??
            null;
          return {
            lineage: occurrence.lineage,
            copy: where?.copy ?? null,
            path: where?.path ?? null,
            commit: occurrence.commit,
            file: occurrence.file,
            line: occurrence.startLine,
            endLine: occurrence.endLine,
            column: occurrence.startColumn,
            commitDate: occurrence.commitDate,
            foundAt: occurrence.recordedAt,
          };
        }),
        occurrences: found.length,
        repos,
        mergedFrom: (mergedFrom.get(issue) ?? []).sort(compareText),
        history: history.filter(
          (event) =>
            ("issue" in event && own.has(event.issue)) || (event.type === "merge" && own.has(event.into)) || (event.type === "unmerge" && own.has(event.from)),
        ),
      },
    ];
  });
  issues.sort((a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state] || compareText(a.firstSeen, b.firstSeen) || compareText(a.issue, b.issue));
  return { issues, unsorted };
}

/** A watched copy's secret scans, for coverage. */
export interface SecretCoverage {
  /** Commits whose history has been scanned in the copy's lineage. */
  scannedHeads: number;
  /** The newest secret scan (or skip), and the newest that ended `ok`. */
  last: SecretScanAttempt | null;
  lastOk: SecretScanAttempt | null;
}

export interface CopySecrets {
  copy: string;
  lineage: string | null;
  /** Secrets committed in the copy's history: open, then closed. */
  issues: SecretIssue[];
  coverage: SecretCoverage;
  key: SecretKeyState;
  unsorted: number;
}

function coverageOf(db: AppsecDatabase, copy: string, lineage: string | null): SecretCoverage {
  const attempts = secretScanAttemptsOf(db, copy, { limit: 50 });
  return {
    scannedHeads: lineage ? scannedHeads(db, lineage).length : 0,
    last: attempts[0] ?? null,
    lastOk: attempts.find((attempt) => attempt.outcome === "ok") ?? null,
  };
}

/** The secrets committed in a watched copy's history, with their history, its secret scans and the key's state. */
export function copySecrets(ctx: IdentityContext, copy: string, options: { history?: boolean } = {}): CopySecrets {
  const { db } = ctx;
  const lineage = copyLineages(readerOf(db)).get(copy)?.lineage_root ?? null;
  const built = lineage === null ? { issues: [], unsorted: 0 } : buildSecretIssues(db, { lineage, history: options.history ?? true, preferCopy: copy });
  return { copy, lineage, issues: built.issues, coverage: coverageOf(db, copy, lineage), key: secretKeyState(db, ctx.app.config.appHome), unsorted: built.unsorted };
}

export interface SecretOverview {
  /** Open secret issues across every watched repository, oldest first. */
  open: SecretIssue[];
  /** Rotated or marked not a secret. */
  closed: number;
  /** Found only in repositories no longer watched. */
  notWatched: number;
  key: SecretKeyState;
  unsorted: number;
  /** When the reading was made: "now" for ages. */
  now: string;
}

/** Secrets across every watched repository, for the Security page. */
export function secretOverview(ctx: IdentityContext): SecretOverview {
  const { issues, unsorted } = buildSecretIssues(ctx.db);
  return {
    open: issues.filter((issue) => issue.state === "open"),
    closed: issues.filter((issue) => issue.state === "closed").length,
    notWatched: issues.filter((issue) => issue.state === "not-watched").length,
    key: secretKeyState(ctx.db, ctx.app.config.appHome),
    unsorted,
    now: readingNow(ctx.db),
  };
}

/** One secret issue with every place it was committed and its whole history; null when it is not a secret issue. */
export function secretIssueDetail(ctx: IdentityContext, issue: string): SecretIssue | null {
  const merges = currentMerges(ctx.db);
  const canonical = canonicalIssue(merges, issue);
  return buildSecretIssues(ctx.db, { history: true }).issues.find((entry) => entry.issue === canonical) ?? null;
}
