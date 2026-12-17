// What the Security pages and `gitlib appsec issues` read about code and infrastructure issues (question 2 for E9 and
// E10), in the same terms as dependency issues (../issues/read.ts): open at a watched copy's default-branch tip and not
// suppressed; suppressed when a statement in force closes it; tags only; or gone. Statements, merges and history are the
// same as for every issue.

import { SEVERITY_LEVELS, type SeverityLevel, type SeverityRating, compareSeverity } from "../dependencies/severity.js";
import { copyLineages, localCopies, readerOf, watchedCopies } from "../identities/read.js";
import type { IdentityContext } from "../identities/sync.js";
import { issueHandle } from "../issues/keys.js";
import { linksOf } from "../issues/pipeline.js";
import {
  CLOSING_STATUSES,
  issueOverview,
  issueReading,
  statementFor,
  statementsInForce,
  triageHistory,
  type IssueOverview,
  type IssueReading,
  type IssueState,
  type IssueStatement,
  type KindCounts,
  type TriageEvent,
} from "../issues/read.js";
import { canonicalIssue, issuesByKey, type IssueRecord } from "../issues/triage.js";
import type { FindingSeverity } from "../scan-runner/contract.js";
import { currentFindingOccurrences, type CurrentFindingOccurrence, type FindingIssueParts } from "./occurrences.js";
import { FINDING_KINDS, type FindingKind } from "./schema.js";

/** A scanner's severity on gitlib's scale: informational findings rate as "none". */
export function findingRating(severity: FindingSeverity): SeverityRating {
  return { level: severity === "info" ? "none" : severity, score: null, source: "label", vector: null };
}

/** Where a finding is now. */
export interface FindingLocation {
  file: string;
  startLine: number | null;
  endLine: number | null;
}

/** A code or infrastructure issue as one copy shows it. */
export interface FindingIssue {
  issue: string;
  handle: string;
  kind: FindingKind;
  lineage: string;
  /** The scanner that reported it (opengrep, trivy). */
  scanner: string;
  /** The rule it is keyed by (its id when first seen). */
  rule: string;
  /** The rule ids its occurrences have now: another id than `rule` when a rules upgrade renamed it. */
  rules: string[];
  /** What the rule finds, in its own words. */
  title: string;
  /** Infrastructure: what the check is about. */
  description: string | null;
  /** Infrastructure: the kind of configuration (dockerfile, kubernetes, terraform, compose, …). */
  type: string | null;
  severity: SeverityRating;
  cwe: string[];
  owasp: string[];
  references: string[];
  /** The file it is in now (the first of its locations), else where it was first found. */
  file: string;
  /** Where it was first found: the file in its key. */
  firstFile: string;
  /** Infrastructure: the resource the scanner named (a Terraform resource, a Compose service), when it named one. */
  resource: string | null;
  /** Where it is at this copy's followed commits now: the tip's first. */
  locations: FindingLocation[];
  firstSeen: string;
  mergedFrom: string[];
  merged: { issue: string; handle: string; rule: string; file: string }[];
  state: IssueState;
  suppressed: boolean;
  statement: IssueStatement | null;
  tip: boolean;
  tags: string[];
  occurrences: number;
  history: TriageEvent[];
}

export interface CopyFindingIssues {
  copy: string;
  kind: FindingKind;
  lineage: string | null;
  /** Open, suppressed and tags-only issues: most severe first, then oldest. */
  issues: FindingIssue[];
  /** Issues of the lineage at none of this copy's followed commits now, newest first (at most 50). */
  gone: FindingIssue[];
  unsorted: number;
}

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const tagName = (ref: string): string | null => (ref.startsWith("refs/tags/") ? ref.slice("refs/tags/".length) : null);
const sortedUnique = (values: Iterable<string>): string[] => [...new Set(values)].sort(compareText);
const STATE_ORDER: Record<IssueState, number> = { open: 0, suppressed: 1, "tags-only": 2, gone: 3 };

const compareIssues = (a: FindingIssue, b: FindingIssue): number =>
  STATE_ORDER[a.state] - STATE_ORDER[b.state] || compareSeverity(b.severity, a.severity) || compareText(a.firstSeen, b.firstSeen) || compareText(a.issue, b.issue);

const resourceOf = (anchor: string, kind: FindingKind): string | null => (kind === "infrastructure" && anchor !== "" && !anchor.startsWith("lines:") ? anchor : null);

function issueView(
  record: IssueRecord,
  occurrences: readonly CurrentFindingOccurrence[],
  copy: string,
  statements: readonly IssueStatement[],
  mergedFrom: readonly IssueRecord[],
): FindingIssue {
  const parts = record.parts as unknown as FindingIssueParts;
  const kind = record.kind as FindingKind;
  const here = occurrences.map((occurrence) => ({ occurrence, places: occurrence.places.filter((place) => place.copy === copy) })).filter((item) => item.places.length > 0);
  const atTip = here.filter((item) => item.places.some((place) => place.tip));
  const tip = atTip.length > 0;
  const tags = sortedUnique(here.flatMap((item) => item.places.flatMap((place) => place.refs.flatMap((ref) => tagName(ref) ?? []))));
  const statement = statementFor(statements, record.issue, copy);
  const suppressed = statement !== null && CLOSING_STATUSES.includes(statement.status);
  const state: IssueState = tip ? (suppressed ? "suppressed" : "open") : tags.length > 0 ? "tags-only" : "gone";
  // What it says about itself comes from where it is now (the tip first), else from any occurrence.
  const shown = [...atTip, ...here].map((item) => item.occurrence);
  const named = shown[0] ?? occurrences[0];
  const seen = new Set<string>();
  const locations: FindingLocation[] = [];
  for (const occurrence of shown) {
    const location = { file: occurrence.finding.file, startLine: occurrence.finding.startLine, endLine: occurrence.finding.endLine };
    const key = `${location.file}:${location.startLine}:${location.endLine}`;
    if (!seen.has(key)) {
      seen.add(key);
      locations.push(location);
    }
  }
  const severities = shown.map((occurrence) => findingRating(occurrence.finding.severity));
  return {
    issue: record.issue,
    handle: issueHandle(record.issue),
    kind,
    lineage: record.lineage ?? "",
    scanner: named?.finding.scanner ?? parts.scanner,
    rule: parts.rule,
    rules: sortedUnique(occurrences.map((occurrence) => occurrence.finding.rule)),
    title: named?.finding.title ?? parts.rule,
    description: named?.finding.detail.description ?? null,
    type: named?.finding.detail.type ?? null,
    severity: severities.sort((a, b) => compareSeverity(b, a))[0] ?? (named ? findingRating(named.finding.severity) : findingRating("info")),
    cwe: named?.finding.detail.cwe ?? [],
    owasp: named?.finding.detail.owasp ?? [],
    references: named?.finding.detail.references ?? [],
    file: locations[0]?.file ?? parts.file,
    firstFile: parts.file,
    resource: resourceOf(parts.anchor, kind),
    locations,
    firstSeen: record.recordedAt,
    mergedFrom: mergedFrom.map((merged) => merged.issue),
    merged: mergedFrom.map((merged) => {
      const mergedParts = merged.parts as unknown as FindingIssueParts;
      return { issue: merged.issue, handle: issueHandle(merged.issue), rule: mergedParts.rule, file: mergedParts.file };
    }),
    state,
    suppressed,
    statement,
    tip,
    tags,
    occurrences: here.length,
    history: [],
  };
}

export interface CopyFindingIssuesOptions {
  reading?: IssueReading;
  /** Include each issue's history and the issues that are gone. Default true. */
  history?: boolean;
}

/** The code (or infrastructure) issues of the watched copy `copy`: open, suppressed and tags-only, and those gone. */
export function copyFindingIssues(ctx: IdentityContext, copy: string, kind: FindingKind, options: CopyFindingIssuesOptions = {}): CopyFindingIssues {
  const { db } = ctx;
  const read = readerOf(db);
  const reading = options.reading ?? issueReading(ctx);
  const withHistory = options.history ?? true;
  const lineage = copyLineages(read).get(copy)?.lineage_root ?? null;
  if (lineage === null) return { copy, kind, lineage, issues: [], gone: [], unsorted: 0 };

  const current = [...currentFindingOccurrences(db, kind, { copies: [copy] }).occurrences.values()];
  const links = linksOf(db, current.map((occurrence) => occurrence.key));
  const byIssue = new Map<string, CurrentFindingOccurrence[]>();
  let unsorted = 0;
  for (const occurrence of current) {
    const link = links.get(occurrence.key);
    if (!link) {
      unsorted++;
      continue;
    }
    const issue = canonicalIssue(reading.merges, link.issue);
    byIssue.set(issue, [...(byIssue.get(issue) ?? []), occurrence]);
  }

  const goneKeys = withHistory
    ? db.read((conn) =>
        (
          conn
            .prepare(
              `SELECT issue.issue AS issue FROM issues issue JOIN recordings recording ON recording.id = issue.recording_id
               WHERE issue.lineage_root = ? AND issue.kind = ? ORDER BY recording.recorded_at DESC`,
            )
            .all(lineage, kind) as { issue: string }[]
        )
          .map((row) => row.issue)
          .filter((issue) => !reading.merges.has(issue) && !byIssue.has(issue))
          .slice(0, 50),
      )
    : [];

  const mergedFrom = new Map<string, string[]>();
  for (const [issue] of reading.merges) {
    const target = canonicalIssue(reading.merges, issue);
    mergedFrom.set(target, [...(mergedFrom.get(target) ?? []), issue]);
  }
  const keys = [...byIssue.keys(), ...goneKeys];
  const records = issuesByKey(db, [...keys, ...keys.flatMap((issue) => mergedFrom.get(issue) ?? [])]);
  const statements = statementsInForce(db, keys, { validAt: reading.now });
  const view = (issue: string, occurrences: CurrentFindingOccurrence[]) =>
    issueView(records.get(issue)!, occurrences, copy, statements, (mergedFrom.get(issue) ?? []).sort(compareText).flatMap((merged) => records.get(merged) ?? []));

  const issues = [...byIssue].filter(([issue]) => records.get(issue)?.kind === kind).map(([issue, occurrences]) => view(issue, occurrences)).sort(compareIssues);
  const gone = goneKeys.filter((issue) => records.has(issue)).map((issue) => view(issue, []));
  if (withHistory) {
    const shown = [...issues, ...gone];
    const history = triageHistory(db, shown.flatMap((issue) => [issue.issue, ...issue.mergedFrom]));
    for (const issue of shown) {
      const own = new Set([issue.issue, ...issue.mergedFrom]);
      issue.history = history.filter(
        (event) =>
          ("issue" in event && own.has(event.issue)) || (event.type === "merge" && own.has(event.into)) || (event.type === "unmerge" && own.has(event.from)),
      );
    }
  }
  return { copy, kind, lineage, issues, gone, unsorted };
}

// ---- every watched repository ----

/** An open code or infrastructure issue on the Security page: where it is open. */
export interface OverviewFindingIssue extends FindingIssue {
  repos: { copy: string; path: string }[];
}

/** Open issues of every kind across the watched repositories: dependencies (as `issueOverview` reads them), code and infrastructure. */
export interface AllIssuesOverview extends IssueOverview {
  /** Open code and infrastructure issues at watched default-branch tips, most severe first, then oldest. */
  findings: OverviewFindingIssue[];
}

/** Open issues across every watched repository, every kind, by kind and severity (question 2, for the Security page). */
export function allIssuesOverview(ctx: IdentityContext): AllIssuesOverview {
  const dependencies: IssueOverview = issueOverview(ctx);
  const read = readerOf(ctx.db);
  const reading = issueReading(ctx);
  const lineages = copyLineages(read);
  const paths = localCopies(read);
  const copies = [...watchedCopies(read).keys()].filter((copy) => lineages.has(copy));

  const kinds: KindCounts[] = [...dependencies.kinds];
  const findings: OverviewFindingIssue[] = [];
  let suppressedTotal = dependencies.suppressed;
  let tagsOnlyTotal = dependencies.tagsOnly;
  let unsorted = dependencies.unsorted;
  for (const kind of FINDING_KINDS) {
    const open = new Map<string, OverviewFindingIssue>();
    const suppressed = new Set<string>();
    const tagsOnly = new Set<string>();
    for (const copy of copies) {
      const result = copyFindingIssues(ctx, copy, kind, { reading, history: false });
      unsorted += result.unsorted;
      const where = { copy, path: paths.get(copy)?.path ?? copy };
      for (const issue of result.issues) {
        if (issue.state === "open") {
          const entry = open.get(issue.issue) ?? { ...issue, repos: [] };
          entry.repos.push(where);
          open.set(issue.issue, entry);
        } else if (issue.state === "suppressed") suppressed.add(issue.issue);
        else if (issue.state === "tags-only") tagsOnly.add(issue.issue);
      }
    }
    for (const issue of open.keys()) {
      suppressed.delete(issue);
      tagsOnly.delete(issue);
    }
    for (const issue of suppressed) tagsOnly.delete(issue);
    const list = [...open.values()].sort(compareIssues);
    findings.push(...list);
    suppressedTotal += suppressed.size;
    tagsOnlyTotal += tagsOnly.size;
    if (list.length > 0 || suppressed.size > 0) {
      const counts = Object.fromEntries(SEVERITY_LEVELS.map((level) => [level, 0])) as Record<SeverityLevel, number>;
      for (const issue of list) counts[issue.severity.level]++;
      kinds.push({ kind, open: counts, total: list.length, suppressed: suppressed.size });
    }
  }
  findings.sort(compareIssues);
  return { ...dependencies, kinds, findings, suppressed: suppressedTotal, tagsOnly: tagsOnlyTotal, unsorted };
}

// ---- one issue ----

export interface FindingIssueDetail {
  record: IssueRecord;
  canonical: string;
  copies: { copy: string; path: string; issue: FindingIssue }[];
  statements: IssueStatement[];
  history: TriageEvent[];
}

/** One code or infrastructure issue across the watched copies of its lineage, with its statements and history. */
export function findingIssueDetail(ctx: IdentityContext, record: IssueRecord): FindingIssueDetail {
  const read = readerOf(ctx.db);
  const reading = issueReading(ctx);
  const canonical = canonicalIssue(reading.merges, record.issue);
  const lineages = copyLineages(read);
  const paths = localCopies(read);
  const kind = record.kind as FindingKind;
  const copies = [...watchedCopies(read).keys()].filter((copy) => record.lineage !== null && lineages.get(copy)?.lineage_root === record.lineage);
  const views = copies.flatMap((copy) => {
    const found = copyFindingIssues(ctx, copy, kind, { reading }).issues.find((issue) => issue.issue === canonical);
    return found ? [{ copy, path: paths.get(copy)?.path ?? copy, issue: found }] : [];
  });
  const mergedFrom = [...reading.merges.keys()].filter((issue) => canonicalIssue(reading.merges, issue) === canonical);
  return {
    record,
    canonical,
    copies: views,
    statements: statementsInForce(ctx.db, [canonical], { validAt: reading.now }),
    history: triageHistory(ctx.db, [canonical, ...mergedFrom]),
  };
}

export const isFindingKind = (kind: string): kind is FindingKind => (FINDING_KINDS as readonly string[]).includes(kind);
