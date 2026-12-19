// What the Security pages and `gitlib appsec issues` read about issues (E7 steps 1–2, question 2): which issues are
// open on a repository now, which are suppressed, who decided what, when and why, and how long each has been open.
//
// - An issue is **open** when it is at a watched copy's default-branch tip and no statement in force closes it;
//   **suppressed** when one does (OpenVEX `not_affected` or `fixed`); **tags only** when it is at tags but not the tip;
//   **gone** when it is at none of the followed commits any more.
// - Statements attach to the issue's lineage, so they cover every copy; one scoped to a copy takes precedence there.
// - A merged issue shows as the issue it was merged into, whose statements cover both.
// - Age is from when gitlib first recorded the issue.

import type { SQLInputValue } from "node:sqlite";
import type { Actor, AppsecDatabase } from "../db/database.js";
import { asOfSql } from "../db/facts.js";
import { isoTime } from "../db/time.js";
import type { VulnerabilityGroup } from "../dependencies/groups.js";
import type { MatchFinding } from "../dependencies/matching.js";
import { parsePurl, osvPackageName } from "../dependencies/purl.js";
import { compareSeverity, highestSeverity, SEVERITY_LEVELS, UNKNOWN_SEVERITY, type SeverityLevel, type SeverityRating } from "../dependencies/severity.js";
import { copyLineages, forgeCopies, localCopies, readerOf, remotesOf, watchedCopies, type FactReader } from "../identities/read.js";
import type { IdentityContext } from "../identities/sync.js";
import { vulnerablePackages, type PackageVulnerability } from "../scanning/results.js";
import { secretOverview } from "../secrets/read.js";
import { groupsWithCorrections, TRIAGE_SOURCE } from "./aliases.js";
import { dependabotFixFinder, type DependabotFix, type DependabotFixFinder } from "./dependabot.js";
import { issueHandle, type DependencyIssueParts } from "./keys.js";
import { currentDependencyOccurrences, type CurrentOccurrence } from "./occurrences.js";
import { linksOf } from "./sorting.js";
import { canonicalIssue, currentMerges, issuesByKey, type IssueRecord } from "./triage.js";
import { ISSUE_STATEMENTS, LINEAGE_SCOPE, type IssueKind, type VexJustification, type VexStatus } from "./schema.js";
import { rotationHistory, type SecretRotation } from "../secrets/rotation.js";

/** Statuses that close an issue. `affected` and `under_investigation` leave it open, with the statement shown. */
export const CLOSING_STATUSES: readonly VexStatus[] = ["not_affected", "fixed"];

export type IssueState = "open" | "suppressed" | "tags-only" | "gone";

/** An OpenVEX statement as recorded. */
export interface IssueStatement {
  /** The issue it was made on (an issue merged into another shows the statements of that one). */
  issue: string;
  /** `lineage` (every copy) or a copy key. */
  scope: string;
  status: VexStatus;
  justification: VexJustification | null;
  reason: string | null;
  validFrom: string;
  validTo: string | null;
  /** A row that withdrew the statement for its issue and scope. */
  withdrawn: boolean;
  actor: Actor;
  recordedAt: string;
  /** Its valid-from is earlier than when it was entered (time model decision 4). */
  backdated: boolean;
}

/** Something that happened to an issue, for its history. */
export type TriageEvent =
  | { type: "first-seen"; at: string; actor: Actor; issue: string }
  | { type: "statement"; at: string; actor: Actor; issue: string; statement: IssueStatement }
  | { type: "merge"; at: string; actor: Actor; issue: string; into: string; reason: string | null }
  | { type: "unmerge"; at: string; actor: Actor; issue: string; from: string; reason: string | null }
  | { type: "split"; at: string; actor: Actor; issue: string; from: string | null; advisory: string; occurrences: number; reason: string | null }
  | { type: "alias"; at: string; actor: Actor; kind: "same" | "different"; advisories: [string, string]; withdrawn: boolean; reason: string | null }
  | { type: "rotation"; at: string; actor: Actor; issue: string; rotation: SecretRotation };

/** A dependency issue as one copy shows it. */
export interface DependencyIssue {
  issue: string;
  /** The first characters of its key, as the pages and the CLI show it. */
  handle: string;
  kind: "dependency";
  lineage: string;
  /** The manifest or lockfile, as a repository path; "" when Syft gave none. */
  manifest: string;
  /** The package's purl without version, or `osv:<ecosystem>/<name>`. */
  package: string;
  /** How people name the package: npm's `@scope/name`, Maven's `group:artifact`. */
  name: string;
  ecosystem: string | null;
  /** The advisory it is keyed by: the first sorted into it. */
  firstAdvisory: string;
  /** When gitlib first recorded it. Its age counts from here. */
  firstSeen: string;
  /** Issues merged into this one. */
  mergedFrom: string[];
  /** What each issue merged into this one is: its package, manifest and the advisory it is keyed by. */
  merged: { issue: string; handle: string; name: string; manifest: string; firstAdvisory: string }[];
  /** The vulnerabilities of its current occurrences, most severe first (each alias group once). */
  vulnerabilities: PackageVulnerability[];
  severity: SeverityRating;
  /** The first advisory's vulnerability, by its CVE when it has one. For showing only. */
  displayId: string;
  summary: string | null;
  /**
   * Versions of its package where it is now (issues merged into it may have other packages): at the default-branch tip
   * when it is there, else at the copy's tags.
   */
  versions: string[];
  /** Every manifest its occurrences are in now, its own first. */
  manifests: string[];
  /**
   * Advisories that can be split off it: those of occurrences sorted into it directly, other than its own and its own's
   * aliases.
   */
  splittable: string[];
  /** Licences the SBOM gives for the package where it is now. */
  licenses: string[];
  state: IssueState;
  /** True when the statement in force here closes it, whatever its state. */
  suppressed: boolean;
  /** The statement in force for this copy now: one scoped to the copy, else the lineage's. */
  statement: IssueStatement | null;
  /** It is at the copy's default-branch tip. */
  tip: boolean;
  /** Tag names it is at. */
  tags: string[];
  /** How many occurrences (package and advisory in one SBOM) it has at this copy's followed commits. */
  occurrences: number;
  /** Open Dependabot pull requests that update its package: a fix in progress. */
  dependabot: DependabotFix[];
  /** What happened to it, oldest first: first seen, statements, merges, splits. Empty unless asked for. */
  history: TriageEvent[];
}

export interface CopyIssues {
  copy: string;
  lineage: string | null;
  /** Open, suppressed and tags-only issues: most severe first, then oldest. */
  issues: DependencyIssue[];
  /** Issues of the lineage at none of this copy's followed commits now, newest first (at most 50). */
  gone: DependencyIssue[];
  /** Occurrences at this copy that are not sorted into issues yet (they are at the end of the next scan or re-match). */
  unsorted: number;
  /** Triage on this repository's issues and advisories, newest first (at most 50). */
  log: TriageEvent[];
}

/** What one read shares across copies: groups, merges, the Dependabot check, the time. */
export interface IssueReading {
  now: string;
  groups: VulnerabilityGroup[];
  merges: Map<string, string>;
  dependabot: DependabotFixFinder;
}

/**
 * "Now" for reading what is in force: gitlib's clock, or the newest recorded time if that is later (recorded times run a
 * millisecond ahead when the clock stands still or steps back, and a statement entered now starts at its recorded time).
 */
export function readingNow(db: AppsecDatabase): string {
  const clock = isoTime(db.now());
  const newest = db.read((conn) => (conn.prepare("SELECT MAX(recorded_at) AS newest FROM recordings").get() as { newest: string | null }).newest);
  return newest !== null && newest > clock ? newest : clock;
}

export function issueReading(ctx: IdentityContext): IssueReading {
  return {
    now: readingNow(ctx.db),
    groups: groupsWithCorrections(ctx.db),
    merges: currentMerges(ctx.db),
    dependabot: dependabotFixFinder(ctx.app),
  };
}

// ---- statements and history ----

interface StatementRow {
  issue: string;
  scope: string;
  status: VexStatus;
  justification: VexJustification | null;
  reason: string | null;
  valid_from: string;
  valid_to: string | null;
  retracted: number;
  recorded_at: string;
  actor: string;
}

const toStatement = (row: StatementRow): IssueStatement => ({
  issue: row.issue,
  scope: row.scope,
  status: row.status,
  justification: row.justification,
  reason: row.reason,
  validFrom: row.valid_from,
  validTo: row.valid_to,
  withdrawn: Number(row.retracted) === 1,
  actor: row.actor as Actor,
  recordedAt: row.recorded_at,
  backdated: Number(row.retracted) === 0 && row.valid_from < row.recorded_at,
});

/** The statements in force at `validAt` (default: now) on `issues`, as gitlib knows them now (or as of `asOf`). */
export function statementsInForce(db: AppsecDatabase, issues: readonly string[], options: { validAt?: string; asOf?: string } = {}): IssueStatement[] {
  if (issues.length === 0) return [];
  const { sql, params } = asOfSql(ISSUE_STATEMENTS, {
    keys: { issue: [...new Set(issues)] },
    validAt: options.validAt ?? readingNow(db),
    ...(options.asOf === undefined ? {} : { asOf: options.asOf }),
  });
  return db.read((conn) =>
    (
      conn
        .prepare(`SELECT statement.*, recording.actor AS actor FROM (${sql}) statement JOIN recordings recording ON recording.id = statement.recording_id`)
        .all(...params) as unknown as StatementRow[]
    ).map(toStatement),
  );
}

/** The statement that applies to `copy`: one scoped to it, else the lineage's. */
export function statementFor(statements: readonly IssueStatement[], issue: string, copy: string): IssueStatement | null {
  const mine = statements.filter((statement) => statement.issue === issue);
  return mine.find((statement) => statement.scope === copy) ?? mine.find((statement) => statement.scope === LINEAGE_SCOPE) ?? null;
}

const json = (values: readonly string[]) => JSON.stringify([...new Set(values)]);

/** What happened to `issues` (and the issues merged into them), oldest first, rotation statuses of secrets included. */
export function triageHistory(db: AppsecDatabase, issues: readonly string[]): TriageEvent[] {
  if (issues.length === 0) return [];
  const keys = json(issues);
  return db.read((conn) => {
    const events: TriageEvent[] = [];
    const first = conn
      .prepare(
        `SELECT issue.issue AS issue, recording.recorded_at AS at, recording.actor AS actor
         FROM issues issue JOIN recordings recording ON recording.id = issue.recording_id
         WHERE issue.issue IN (SELECT value FROM json_each(?))`,
      )
      .all(keys) as { issue: string; at: string; actor: string }[];
    for (const row of first) events.push({ type: "first-seen", at: row.at, actor: row.actor as Actor, issue: row.issue });

    const statements = conn
      .prepare(
        `SELECT statement.*, recording.recorded_at AS recorded_at, recording.actor AS actor
         FROM issue_statements statement JOIN recordings recording ON recording.id = statement.recording_id
         WHERE statement.issue IN (SELECT value FROM json_each(?))`,
      )
      .all(keys) as unknown as StatementRow[];
    for (const row of statements) {
      events.push({ type: "statement", at: row.recorded_at, actor: row.actor as Actor, issue: row.issue, statement: toStatement(row) });
    }

    const merges = conn
      .prepare(
        `SELECT merge.issue AS issue, merge.into_issue AS into_issue, merge.reason AS reason, merge.retracted AS retracted,
                recording.recorded_at AS at, recording.actor AS actor
         FROM issue_merges merge JOIN recordings recording ON recording.id = merge.recording_id
         WHERE merge.issue IN (SELECT value FROM json_each(?1)) OR merge.into_issue IN (SELECT value FROM json_each(?1))`,
      )
      .all(keys) as { issue: string; into_issue: string; reason: string | null; retracted: number; at: string; actor: string }[];
    for (const row of merges) {
      events.push(
        Number(row.retracted) === 1
          ? { type: "unmerge", at: row.at, actor: row.actor as Actor, issue: row.issue, from: row.into_issue, reason: row.reason }
          : { type: "merge", at: row.at, actor: row.actor as Actor, issue: row.issue, into: row.into_issue, reason: row.reason },
      );
    }

    const splits = conn
      .prepare(
        `SELECT link.issue AS issue, json_extract(link.parts, '$.advisory') AS advisory, COUNT(*) AS occurrences,
                recording.recorded_at AS at, recording.actor AS actor, recording.detail AS detail
         FROM issue_links link JOIN recordings recording ON recording.id = link.recording_id
         WHERE link.method = 'split' AND (link.issue IN (SELECT value FROM json_each(?1)) OR json_extract(recording.detail, '$.issue') IN (SELECT value FROM json_each(?1)))
         GROUP BY link.recording_id, link.issue, advisory`,
      )
      .all(keys) as { issue: string; advisory: string; occurrences: number; at: string; actor: string; detail: string | null }[];
    for (const row of splits) {
      const detail = row.detail ? (JSON.parse(row.detail) as Record<string, unknown>) : {};
      events.push({
        type: "split",
        at: row.at,
        actor: row.actor as Actor,
        issue: row.issue,
        from: typeof detail["issue"] === "string" ? (detail["issue"] as string) : null,
        advisory: row.advisory,
        occurrences: Number(row.occurrences),
        reason: typeof detail["reason"] === "string" ? (detail["reason"] as string) : null,
      });
    }
    return events;
  }).concat(rotationHistory(db, issues).map((rotation): TriageEvent => ({ type: "rotation", at: rotation.recordedAt, actor: rotation.actor, issue: rotation.issue, rotation })))
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}

/** Alias corrections (and their withdrawals) that name any of `advisories`, oldest first. */
function aliasHistory(db: AppsecDatabase, advisories: readonly string[]): TriageEvent[] {
  if (advisories.length === 0) return [];
  return db.read((conn) =>
    (
      conn
        .prepare(
          `SELECT correction.*, recording.recorded_at AS at, recording.actor AS actor
           FROM advisory_alias_corrections correction JOIN recordings recording ON recording.id = correction.recording_id
           WHERE correction.advisory_a IN (SELECT value FROM json_each(?1)) OR correction.advisory_b IN (SELECT value FROM json_each(?1))
           ORDER BY recording.recorded_at`,
        )
        .all(json(advisories)) as { advisory_a: string; advisory_b: string; kind: "same" | "different"; reason: string | null; retracted: number; at: string; actor: string }[]
    ).map((row) => ({
      type: "alias" as const,
      at: row.at,
      actor: row.actor as Actor,
      kind: row.kind,
      advisories: [row.advisory_a, row.advisory_b] as [string, string],
      withdrawn: Number(row.retracted) === 1,
      reason: row.reason,
    })),
  );
}

// ---- one copy ----

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const tagName = (ref: string): string | null => (ref.startsWith("refs/tags/") ? ref.slice("refs/tags/".length) : null);
const sortedUnique = (values: Iterable<string>): string[] => [...new Set(values)].sort(compareText);

/** How people name a package key: the purl's OSV name, or the name in an `osv:` key. */
export function packageDisplay(pkg: string): { name: string; ecosystem: string | null } {
  if (pkg.startsWith("osv:")) {
    const rest = pkg.slice(4);
    const slash = rest.indexOf("/");
    return slash === -1 ? { name: rest, ecosystem: null } : { name: rest.slice(slash + 1), ecosystem: rest.slice(0, slash) };
  }
  const parsed = parsePurl(pkg);
  return parsed ? { name: osvPackageName(parsed), ecosystem: parsed.ecosystem } : { name: pkg, ecosystem: null };
}

/** The GitHub repositories (`owner/repo`) a watched copy's remotes are linked to, for the Dependabot link. */
function githubSlugsOf(read: FactReader, copy: string): string[] {
  const forges = forgeCopies(read);
  return remotesOf(read, copy).flatMap((link) => {
    const forge = forges.get(link.forge_copy);
    return forge && forge.provider === "github" ? [forge.slug] : [];
  });
}

interface IssueBuild {
  record: IssueRecord;
  occurrences: CurrentOccurrence[];
  /** Keys of the occurrences linked to it directly (not through an issue merged into it). */
  direct?: ReadonlySet<string>;
}

function issueView(
  build: IssueBuild,
  copy: string,
  reading: IssueReading,
  statements: readonly IssueStatement[],
  slugs: readonly string[],
  mergedFrom: IssueRecord[],
): DependencyIssue {
  const parts = build.record.parts as unknown as DependencyIssueParts;
  const display = packageDisplay(parts.package);
  const findings: MatchFinding[] = build.occurrences.map((occurrence) => ({
    advisoryId: occurrence.advisory,
    advisoryModified: null,
    ecosystem: occurrence.ecosystem,
    packageName: occurrence.name,
    packageVersion: occurrence.version,
    purl: occurrence.purl,
  }));
  if (findings.length === 0) {
    findings.push({ advisoryId: parts.advisory, advisoryModified: null, ecosystem: display.ecosystem ?? "", packageName: display.name, packageVersion: "", purl: null });
  }
  const seen = new Set<string>();
  const vulnerabilities = vulnerablePackages(findings, reading.groups)
    .flatMap((pkg) => pkg.vulnerabilities)
    .filter((vulnerability) => (seen.has(vulnerability.ids[0]!) ? false : (seen.add(vulnerability.ids[0]!), true)))
    .sort((a, b) => compareSeverity(b.severity, a.severity) || compareText(a.displayId, b.displayId));
  const keyed = vulnerabilities.find((vulnerability) => vulnerability.ids.includes(parts.advisory)) ?? vulnerabilities[0];
  const places = build.occurrences.flatMap((occurrence) => occurrence.places.filter((place) => place.copy === copy));
  const tip = places.some((place) => place.tip);
  const tags = sortedUnique(places.flatMap((place) => place.refs.flatMap((ref) => tagName(ref) ?? [])));
  const statement = statementFor(statements, build.record.issue, copy);
  const suppressed = statement !== null && CLOSING_STATUSES.includes(statement.status);
  const state: IssueState = tip ? (suppressed ? "suppressed" : "open") : tags.length > 0 ? "tags-only" : "gone";
  const keyedIds = new Set(vulnerabilities.find((vulnerability) => vulnerability.ids.includes(parts.advisory))?.ids ?? [parts.advisory]);
  // At the tip, its versions are the tip's: tags may hold older ones. Tags-only, every version at this copy's tags.
  const shownHere = (occurrence: CurrentOccurrence): boolean =>
    tip ? occurrence.places.some((place) => place.copy === copy && place.tip) : state === "tags-only" ? occurrence.places.some((place) => place.copy === copy) : true;
  // Its own package names it; an issue merged into it may be another package.
  const own = build.occurrences.filter((occurrence) => occurrence.issue.parts.package === parts.package);
  const named = own[0] ?? build.occurrences[0];
  const ecosystem = named?.ecosystem ?? display.ecosystem;
  const name = named?.name ?? display.name;
  return {
    issue: build.record.issue,
    handle: issueHandle(build.record.issue),
    kind: "dependency",
    lineage: build.record.lineage ?? "",
    manifest: parts.manifest,
    package: parts.package,
    name,
    ecosystem,
    firstAdvisory: parts.advisory,
    firstSeen: build.record.recordedAt,
    mergedFrom: mergedFrom.map((record) => record.issue),
    merged: mergedFrom.map((record) => {
      const mergedParts = record.parts as unknown as DependencyIssueParts;
      return {
        issue: record.issue,
        handle: issueHandle(record.issue),
        name: packageDisplay(mergedParts.package).name,
        manifest: mergedParts.manifest,
        firstAdvisory: mergedParts.advisory,
      };
    }),
    vulnerabilities,
    severity: vulnerabilities.length > 0 ? highestSeverity(vulnerabilities.map((vulnerability) => vulnerability.severity)) : UNKNOWN_SEVERITY,
    displayId: keyed?.displayId ?? parts.advisory,
    summary: keyed?.summary ?? null,
    versions: sortedUnique((own.length > 0 ? own : build.occurrences).filter(shownHere).map((occurrence) => occurrence.version).filter((version) => version !== "")),
    // Not the aliases of the advisory it is keyed by: split off, they would make a second issue for the same vulnerability.
    splittable: sortedUnique(
      build.occurrences
        .filter((occurrence) => build.direct?.has(occurrence.key) && occurrence.advisory !== parts.advisory && !keyedIds.has(occurrence.advisory))
        .map((occurrence) => occurrence.advisory),
    ),
    manifests: [parts.manifest, ...sortedUnique(build.occurrences.map((occurrence) => occurrence.issue.parts.manifest)).filter((manifest) => manifest !== parts.manifest)],
    licenses: sortedUnique(build.occurrences.flatMap((occurrence) => occurrence.licenses)),
    state,
    suppressed,
    statement,
    tip,
    tags,
    occurrences: build.occurrences.filter((occurrence) => occurrence.places.some((place) => place.copy === copy)).length,
    dependabot: build.occurrences.length > 0 && slugs.length > 0 ? reading.dependabot(slugs, ecosystem, name) : [],
    history: [],
  };
}

const STATE_ORDER: Record<IssueState, number> = { open: 0, suppressed: 1, "tags-only": 2, gone: 3 };

const compareIssues = (a: DependencyIssue, b: DependencyIssue): number =>
  STATE_ORDER[a.state] - STATE_ORDER[b.state] ||
  compareSeverity(b.severity, a.severity) ||
  compareText(a.firstSeen, b.firstSeen) ||
  compareText(a.issue, b.issue);

export interface CopyIssuesOptions {
  reading?: IssueReading;
  /** Include each issue's history, the issues that are gone, and the repository's triage log. Default true. */
  history?: boolean;
}

/** The issues of the watched copy `copy`: open, suppressed and tags-only, with their history; and those gone. */
export function copyIssues(ctx: IdentityContext, copy: string, options: CopyIssuesOptions = {}): CopyIssues {
  const { db } = ctx;
  const read = readerOf(db);
  const reading = options.reading ?? issueReading(ctx);
  const withHistory = options.history ?? true;
  const lineage = copyLineages(read).get(copy)?.lineage_root ?? null;
  if (lineage === null) return { copy, lineage, issues: [], gone: [], unsorted: 0, log: [] };

  const current = [...currentDependencyOccurrences(db, { copies: [copy] }).values()];
  const links = linksOf(db, current.map((occurrence) => occurrence.key));
  const byIssue = new Map<string, CurrentOccurrence[]>();
  const direct = new Set<string>();
  let unsorted = 0;
  for (const occurrence of current) {
    const link = links.get(occurrence.key);
    if (!link) {
      unsorted++;
      continue;
    }
    const issue = canonicalIssue(reading.merges, link.issue);
    if (issue === link.issue) direct.add(occurrence.key);
    byIssue.set(issue, [...(byIssue.get(issue) ?? []), occurrence]);
  }

  // Issues of the lineage that are at none of this copy's followed commits now, newest first.
  const goneKeys = withHistory
    ? db.read(
        (conn) =>
          (
            conn
              .prepare(
                `SELECT issue.issue AS issue FROM issues issue JOIN recordings recording ON recording.id = issue.recording_id
                 WHERE issue.lineage_root = ? AND issue.kind = 'dependency' ORDER BY recording.recorded_at DESC`,
              )
              .all(lineage) as { issue: string }[]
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
  const slugs = githubSlugsOf(read, copy);
  const view = (issue: string, occurrences: CurrentOccurrence[]) =>
    issueView(
      { record: records.get(issue)!, occurrences, direct },
      copy,
      reading,
      statements,
      slugs,
      (mergedFrom.get(issue) ?? []).sort(compareText).flatMap((merged) => records.get(merged) ?? []),
    );

  const issues = [...byIssue].filter(([issue]) => records.has(issue)).map(([issue, occurrences]) => view(issue, occurrences)).sort(compareIssues);
  const gone = goneKeys.filter((issue) => records.has(issue)).map((issue) => view(issue, []));

  let log: TriageEvent[] = [];
  if (withHistory) {
    const shown = [...issues, ...gone];
    const history = triageHistory(db, shown.flatMap((issue) => [issue.issue, ...issue.mergedFrom]));
    for (const issue of shown) {
      const own = new Set([issue.issue, ...issue.mergedFrom]);
      issue.history = history.filter(
        (event) =>
          ("issue" in event && own.has(event.issue)) ||
          (event.type === "merge" && own.has(event.into)) ||
          (event.type === "unmerge" && own.has(event.from)) ||
          (event.type === "split" && event.from !== null && own.has(event.from)),
      );
    }
    const advisories = sortedUnique(shown.flatMap((issue) => issue.vulnerabilities.flatMap((vulnerability) => vulnerability.ids)));
    log = [...history.filter((event) => event.type !== "first-seen"), ...aliasHistory(db, advisories)]
      .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
      .slice(0, 50);
  }
  return { copy, lineage, issues, gone, unsorted, log };
}

// ---- every watched repository ----

/** An open issue on the Security page: where it is open. */
export interface OverviewIssue extends DependencyIssue {
  repos: { copy: string; path: string }[];
}

export interface KindCounts {
  kind: IssueKind;
  /** Open issues at default-branch tips, by severity. */
  open: Record<SeverityLevel, number>;
  total: number;
  suppressed: number;
}

export interface IssueOverview {
  /** One entry per kind that has issues. */
  kinds: KindCounts[];
  /** Open issues at watched default-branch tips, most severe first, then oldest. Each issue once. */
  open: OverviewIssue[];
  suppressed: number;
  /** Issues at tags only, across watched repositories. */
  tagsOnly: number;
  /** Occurrences not sorted into issues yet. */
  unsorted: number;
}

/** Open issues across every watched repository, by kind and severity (question 2, for the Security page). */
export function issueOverview(ctx: IdentityContext): IssueOverview {
  const read = readerOf(ctx.db);
  const reading = issueReading(ctx);
  const lineages = copyLineages(read);
  const paths = localCopies(read);
  const open = new Map<string, OverviewIssue>();
  const suppressed = new Set<string>();
  const tagsOnly = new Set<string>();
  let unsorted = 0;
  for (const copy of [...watchedCopies(read).keys()].filter((key) => lineages.has(key))) {
    const result = copyIssues(ctx, copy, { reading, history: false });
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
  const counts = Object.fromEntries(SEVERITY_LEVELS.map((level) => [level, 0])) as Record<SeverityLevel, number>;
  for (const issue of list) counts[issue.severity.level]++;
  const kinds: KindCounts[] = list.length > 0 || suppressed.size > 0 ? [{ kind: "dependency", open: counts, total: list.length, suppressed: suppressed.size }] : [];
  // Secrets: Gitleaks rates none, so an open secret counts as of unknown severity; "suppressed" is rotated or not a
  // secret. The secrets themselves are listed by the Security page's Secrets section.
  const secrets = secretOverview(ctx);
  if (secrets.open.length > 0 || secrets.closed > 0) {
    const secretCounts = Object.fromEntries(SEVERITY_LEVELS.map((level) => [level, 0])) as Record<SeverityLevel, number>;
    secretCounts.unknown = secrets.open.length;
    kinds.push({ kind: "secret", open: secretCounts, total: secrets.open.length, suppressed: secrets.closed });
  }
  return { kinds, open: list, suppressed: suppressed.size, tagsOnly: tagsOnly.size, unsorted: unsorted + secrets.unsorted };
}

// ---- one issue ----

export interface IssueDetail {
  record: IssueRecord;
  /** The issue it is triaged as (itself unless merged). */
  canonical: string;
  /** The issue as each watched copy of its lineage shows it, where it is at a followed commit. */
  copies: { copy: string; path: string; issue: DependencyIssue }[];
  /** Statements in force now on the issue it is triaged as. */
  statements: IssueStatement[];
  history: TriageEvent[];
}

/** One issue across the watched copies of its lineage, with its statements and history. */
export function issueDetail(ctx: IdentityContext, record: IssueRecord): IssueDetail {
  const read = readerOf(ctx.db);
  const reading = issueReading(ctx);
  const canonical = canonicalIssue(reading.merges, record.issue);
  const lineages = copyLineages(read);
  const paths = localCopies(read);
  const copies = [...watchedCopies(read).keys()].filter((copy) => record.lineage !== null && lineages.get(copy)?.lineage_root === record.lineage);
  const views = copies.flatMap((copy) => {
    const found = copyIssues(ctx, copy, { reading, history: false }).issues.find((issue) => issue.issue === canonical);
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

/** For tests and the CLI: the triage recordings, newest first. */
export function triageRecordings(db: AppsecDatabase, limit = 50): { id: number; at: string; actor: Actor; detail: Record<string, unknown> | null }[] {
  const params: SQLInputValue[] = [TRIAGE_SOURCE, limit];
  return db.read((conn) =>
    (conn.prepare("SELECT id, recorded_at, actor, detail FROM recordings WHERE kind = 'user' AND source = ? ORDER BY recorded_at DESC LIMIT ?").all(...params) as {
      id: number;
      recorded_at: string;
      actor: string;
      detail: string | null;
    }[]).map((row) => ({ id: Number(row.id), at: row.recorded_at, actor: row.actor as Actor, detail: row.detail ? (JSON.parse(row.detail) as Record<string, unknown>) : null })),
  );
}
