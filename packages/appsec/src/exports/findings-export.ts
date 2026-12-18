// Findings exports (E7 step 5): the issues of one watched repository, or of every one, as JSON, CSV or SARIF 2.1.0,
// and their triage as OpenVEX 0.2.0. Read from what gitlib holds now (the issue reads the Security tab uses); the
// OpenVEX export can also give the statements as recorded and in force at an earlier time. Nothing here writes.
//
// Secrets export as their issue id (a hash over the Gitleaks rule and the secret's keyed hash), where they were
// committed (commit, file, line) and their rotation status. Never a value, the keyed hash itself, or the code around
// one: gitlib holds none of those but the hash, and every export goes through the scrubber (scrub.ts) last.

import { createHash } from "node:crypto";
import type { SeverityLevel } from "../dependencies/severity.js";
import { copyFindingIssues, type FindingIssue } from "../findings/read.js";
import { FINDING_KINDS } from "../findings/schema.js";
import { copyLineages, localCopies, readerOf, watchedCopies } from "../identities/read.js";
import type { IdentityContext } from "../identities/sync.js";
import { groupsWithCorrections } from "../issues/aliases.js";
import type { DependencyIssueParts } from "../issues/keys.js";
import { copyIssues, statementFor, statementsInForce, type DependencyIssue, type IssueStatement } from "../issues/read.js";
import type { IssueKind, VexJustification, VexStatus } from "../issues/schema.js";
import { canonicalIssue, currentMerges, issuesByKey } from "../issues/triage.js";
import { compareText } from "../reports/read.js";
import { copySecrets } from "../secrets/read.js";
import type { RotationStatus } from "../secrets/schema.js";
import { WITHHELD_PATH } from "../scan-runner/contract.js";
import type { ExportFile } from "./sbom-export.js";
import { fileSafe } from "./sbom-export.js";
import { AppsecExportError } from "./sbom-view.js";
import type { ExportScrubber } from "./scrub.js";

/** The findings formats gitlib exports. */
export const FINDINGS_FORMATS = ["sarif", "json", "csv"] as const;
export type FindingsFormat = (typeof FINDINGS_FORMATS)[number];
export const isFindingsFormat = (value: string): value is FindingsFormat => (FINDINGS_FORMATS as readonly string[]).includes(value);

/** The version of gitlib's own JSON findings format. */
export const FINDINGS_JSON_VERSION = 1;

/** Where an exported issue is. */
export interface ExportedLocation {
  /** A repository path, no leading slash; null when the path is withheld (it contains the secret) or unknown. */
  file: string | null;
  line: number | null;
  endLine: number | null;
  /** Secrets: the commit it was committed in. */
  commit: string | null;
}

/** The triage on an exported issue: an OpenVEX statement (dependencies, code, infrastructure) or a rotation status (secrets). */
export interface ExportedTriage {
  status: VexStatus | RotationStatus;
  justification: VexJustification | null;
  reason: string | null;
  since: string;
  until: string | null;
  by: string;
  /** "lineage" (every copy of the repository) or the copy it is scoped to. Null for rotations. */
  scope: string | null;
}

/** One issue of one repository, as every findings format exports it. */
export interface ExportedIssue {
  repository: string;
  copy: string;
  kind: IssueKind;
  issue: string;
  handle: string;
  /** open, suppressed or tags-only (dependencies, code, infrastructure); open, closed (secrets). */
  state: string;
  /** True when triage closes it: suppressed, rotated, not a secret. */
  closed: boolean;
  severity: SeverityLevel;
  score: number | null;
  /** A line: the package and vulnerability, the rule's title, or the secret's rule. */
  title: string;
  /** Dependencies: every advisory id of its vulnerabilities. Code, infrastructure: the rule and its aliases. Secrets: the Gitleaks rule. */
  ids: string[];
  /** The id a rule is listed under: the vulnerability's display id, or the rule. */
  ruleId: string;
  description: string | null;
  cwe: string[];
  references: string[];
  package: { name: string; ecosystem: string | null; versions: string[]; purl: string | null } | null;
  locations: ExportedLocation[];
  /** Secrets: how many places it was committed (the export lists at most 200). */
  occurrences: number;
  firstSeen: string;
  atTip: boolean;
  tags: string[];
  triage: ExportedTriage | null;
}

/** What a findings export covers. */
export interface FindingsScope {
  /** One watched copy, or null for every watched repository. */
  copy: string | null;
}

const advisoryUrl = (id: string) => `https://osv.dev/vulnerability/${encodeURIComponent(id)}`;
const stripSlash = (file: string) => file.replace(/^\/+/, "");

/** The file of a dependency issue's manifest: a lockfile, or the Dockerfile of a base image (`Dockerfile FROM image`). */
const manifestFile = (manifest: string): string | null => {
  const file = stripSlash(manifest.split(" FROM ")[0] ?? "");
  return file === "" ? null : file;
};

const statementTriage = (statement: IssueStatement | null): ExportedTriage | null =>
  statement === null
    ? null
    : {
        status: statement.status,
        justification: statement.justification,
        reason: statement.reason,
        since: statement.validFrom,
        until: statement.validTo,
        by: statement.actor,
        scope: statement.scope,
      };

function dependencyRow(repository: string, copy: string, issue: DependencyIssue): ExportedIssue {
  const ids = [...new Set(issue.vulnerabilities.flatMap((vulnerability) => vulnerability.ids))].sort(compareText);
  const purl = issue.package.startsWith("pkg:") && issue.versions.length === 1 ? `${issue.package}@${encodeURIComponent(issue.versions[0]!)}` : null;
  const file = manifestFile(issue.manifest);
  return {
    repository,
    copy,
    kind: "dependency",
    issue: issue.issue,
    handle: issue.handle,
    state: issue.state,
    closed: issue.suppressed,
    severity: issue.severity.level,
    score: issue.severity.score,
    title: `${issue.name} ${issue.versions.join(", ")}: ${issue.displayId}${issue.summary ? ` ${issue.summary}` : ""}`,
    ids: ids.length > 0 ? ids : [issue.firstAdvisory],
    ruleId: issue.displayId,
    description: issue.summary,
    cwe: [],
    references: (ids.length > 0 ? ids : [issue.firstAdvisory]).map(advisoryUrl),
    package: { name: issue.name, ecosystem: issue.ecosystem, versions: issue.versions, purl },
    locations: [{ file, line: null, endLine: null, commit: null }],
    occurrences: issue.occurrences,
    firstSeen: issue.firstSeen,
    atTip: issue.tip,
    tags: issue.tags,
    triage: statementTriage(issue.statement),
  };
}

function findingRow(repository: string, copy: string, issue: FindingIssue): ExportedIssue {
  return {
    repository,
    copy,
    kind: issue.kind,
    issue: issue.issue,
    handle: issue.handle,
    state: issue.state,
    closed: issue.suppressed,
    severity: issue.severity.level,
    score: issue.severity.score,
    title: issue.title,
    ids: [...new Set([issue.rule, ...issue.rules])],
    ruleId: issue.rule,
    description: issue.description,
    cwe: issue.cwe,
    references: issue.references,
    package: null,
    locations: (issue.locations.length > 0 ? issue.locations : [{ file: issue.file, startLine: null, endLine: null }]).map((location) => ({
      file: stripSlash(location.file),
      line: location.startLine,
      endLine: location.endLine,
      commit: null,
    })),
    occurrences: issue.occurrences,
    firstSeen: issue.firstSeen,
    atTip: issue.tip,
    tags: issue.tags,
    triage: statementTriage(issue.statement),
  };
}

/** The issues of the watched copies in `scope`, every kind, as rows. Gone issues are left out. */
export function exportedIssues(ctx: IdentityContext, scope: FindingsScope): ExportedIssue[] {
  const read = readerOf(ctx.db);
  const lineages = copyLineages(read);
  const paths = localCopies(read);
  const copies = (scope.copy === null ? [...watchedCopies(read).keys()].sort(compareText) : [scope.copy]).filter((copy) => lineages.has(copy));
  const rows: ExportedIssue[] = [];
  for (const copy of copies) {
    const repository = paths.get(copy)?.path ?? copy;
    const lineage = lineages.get(copy)!.lineage_root;
    for (const issue of copyIssues(ctx, copy, { history: false }).issues) rows.push(dependencyRow(repository, copy, issue));
    for (const kind of FINDING_KINDS) {
      for (const issue of copyFindingIssues(ctx, copy, kind, { history: false }).issues) rows.push(findingRow(repository, copy, issue));
    }
    for (const secret of copySecrets(ctx, copy).issues) {
      // Only where it was committed in this repository's history: the same secret elsewhere is in that repository's rows.
      const places = secret.places.filter((place) => place.lineage === lineage);
      if (places.length === 0) continue;
      rows.push({
        repository,
        copy,
        kind: "secret",
        issue: secret.issue,
        handle: secret.handle,
        state: secret.state,
        closed: secret.state === "closed",
        severity: "unknown",
        score: null,
        title: `Committed secret (${secret.rule})`,
        ids: [secret.rule],
        ruleId: secret.rule,
        description: secret.description,
        cwe: ["CWE-798"],
        references: [],
        package: null,
        locations: places.map((place) => ({
          file: place.file === WITHHELD_PATH ? null : place.file,
          line: place.line,
          endLine: place.endLine,
          commit: place.commit,
        })),
        occurrences: places.length,
        firstSeen: secret.firstSeen,
        atTip: false,
        tags: [],
        triage: secret.rotation
          ? { status: secret.rotation.status, justification: null, reason: secret.rotation.reason, since: secret.rotation.validFrom, until: null, by: secret.rotation.actor, scope: null }
          : { status: "not_rotated", justification: null, reason: null, since: secret.firstSeen, until: null, by: "gitlib", scope: null },
      });
    }
  }
  return rows;
}

const scopeName = (ctx: IdentityContext, scope: FindingsScope): string =>
  scope.copy === null ? "all-repositories" : fileSafe(localCopies(readerOf(ctx.db)).get(scope.copy)?.path ?? scope.copy);

function finish(scrub: ExportScrubber, value: unknown, file: Omit<ExportFile, "text" | "withheld">, render: (scrubbed: unknown) => string): ExportFile {
  const before = scrub.withheld;
  const text = render(scrub.deep(value));
  return { ...file, text, withheld: scrub.withheld - before };
}

/** gitlib's JSON findings format. */
export function findingsJson(ctx: IdentityContext, scope: FindingsScope, scrub: ExportScrubber): ExportFile {
  const issues = exportedIssues(ctx, scope);
  const value = {
    format: "gitlib-findings",
    version: FINDINGS_JSON_VERSION,
    exportedAt: ctx.db.now().toISOString(),
    repository: scope.copy === null ? null : (issues[0]?.repository ?? localCopies(readerOf(ctx.db)).get(scope.copy)?.path ?? scope.copy),
    issues,
  };
  return finish(scrub, value, { fileName: `${scopeName(ctx, scope)}.findings.json`, mediaType: "application/json" }, (scrubbed) => `${JSON.stringify(scrubbed, null, 2)}\n`);
}

/** The CSV columns, in order. */
export const CSV_COLUMNS = [
  "repository",
  "kind",
  "issue",
  "state",
  "severity",
  "score",
  "title",
  "ids",
  "package",
  "ecosystem",
  "versions",
  "file",
  "line",
  "locations",
  "first_seen",
  "at_tip",
  "tags",
  "triage_status",
  "triage_justification",
  "triage_reason",
  "triage_since",
] as const;

/** One CSV field: quoted when it must be, and with a leading `'` when a spreadsheet would read it as a formula. */
export function csvField(value: string | number | boolean | null): string {
  let text = value === null ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

const locationText = (location: ExportedLocation) =>
  `${location.file ?? WITHHELD_PATH}${location.line !== null ? `:${location.line}` : ""}${location.commit ? `@${location.commit.slice(0, 12)}` : ""}`;

/** One row per issue; its first place in `file` and `line`, every place in `locations`. RFC 4180, CRLF line ends. */
export function findingsCsv(ctx: IdentityContext, scope: FindingsScope, scrub: ExportScrubber): ExportFile {
  const issues = exportedIssues(ctx, scope);
  const rows = issues.map((issue) => {
    const first = issue.locations[0];
    return [
      issue.repository,
      issue.kind,
      issue.issue,
      issue.state,
      issue.severity,
      issue.score,
      issue.title,
      issue.ids.join(" "),
      issue.package?.name ?? null,
      issue.package?.ecosystem ?? null,
      issue.package?.versions.join(" ") ?? null,
      first?.file ?? null,
      first?.line ?? null,
      issue.locations.map(locationText).join("; "),
      issue.firstSeen,
      issue.atTip,
      issue.tags.join(" "),
      issue.triage?.status ?? null,
      issue.triage?.justification ?? null,
      issue.triage?.reason ?? null,
      issue.triage?.since ?? null,
    ];
  });
  return finish(scrub, [[...CSV_COLUMNS], ...rows], { fileName: `${scopeName(ctx, scope)}.findings.csv`, mediaType: "text/csv; charset=utf-8" }, (scrubbed) =>
    (scrubbed as (string | number | boolean | null)[][]).map((row) => `${row.map(csvField).join(",")}\r\n`).join(""),
  );
}

const SARIF_LEVEL: Record<SeverityLevel, "error" | "warning" | "note"> = { critical: "error", high: "error", medium: "warning", low: "note", none: "note", unknown: "note" };

/** A repository path as a SARIF relative URI: each segment percent-encoded. */
const sarifUri = (file: string) => file.split("/").map(encodeURIComponent).join("/");

/** SARIF 2.1.0: one run per repository, tool "gitlib", a rule per vulnerability, code or infrastructure rule and secret rule. */
export function findingsSarif(ctx: IdentityContext, scope: FindingsScope, scrub: ExportScrubber): ExportFile {
  const issues = exportedIssues(ctx, scope);
  const read = readerOf(ctx.db);
  const paths = localCopies(read);
  const copies =
    scope.copy === null ? [...new Set([...[...watchedCopies(read).keys()].filter((copy) => copyLineages(read).has(copy)).sort(compareText)])] : [scope.copy];
  const runs = copies.map((copy) => {
    const mine = issues.filter((issue) => issue.copy === copy);
    const rules = new Map<string, Record<string, unknown>>();
    for (const issue of mine) {
      if (rules.has(issue.ruleId)) continue;
      rules.set(issue.ruleId, {
        id: issue.ruleId,
        shortDescription: { text: issue.kind === "dependency" ? `${issue.ruleId} in ${issue.package?.name ?? "a dependency"}` : issue.title },
        ...(issue.description ? { fullDescription: { text: issue.description } } : {}),
        ...(issue.references[0] ? { helpUri: issue.references[0] } : {}),
        properties: {
          tags: ["security", issue.kind, ...issue.cwe],
          ...(issue.score !== null ? { "security-severity": issue.score.toFixed(1) } : {}),
        },
      });
    }
    const ruleIds = [...rules.keys()];
    return {
      tool: { driver: { name: "gitlib", rules: [...rules.values()] } },
      automationDetails: { id: `gitlib/${paths.get(copy)?.path ?? copy}/` },
      originalUriBaseIds: { REPOROOT: { description: { text: `The root of ${paths.get(copy)?.path ?? copy}` } } },
      results: mine.map((issue) => {
        const located = issue.locations.filter((location) => location.file !== null);
        const message =
          issue.kind === "secret"
            ? `A secret (${issue.ruleId}) was committed in ${issue.occurrences === 1 ? "1 place" : `${issue.occurrences} places`}; rotation status: ${issue.triage?.status ?? "not_rotated"}.${
                located.length < issue.locations.length ? " A path that contains the secret is withheld." : ""
              }`
            : issue.title;
        return {
          ruleId: issue.ruleId,
          ruleIndex: ruleIds.indexOf(issue.ruleId),
          level: issue.kind === "secret" ? "error" : SARIF_LEVEL[issue.severity],
          message: { text: message },
          ...(located.length > 0
            ? {
                locations: located.map((location) => ({
                  physicalLocation: {
                    artifactLocation: { uri: sarifUri(location.file!), uriBaseId: "REPOROOT" },
                    ...(location.line !== null && location.line > 0
                      ? { region: { startLine: location.line, ...(location.endLine !== null && location.endLine >= location.line ? { endLine: location.endLine } : {}) } }
                      : {}),
                  },
                  ...(location.commit ? { properties: { commit: location.commit } } : {}),
                })),
              }
            : {}),
          partialFingerprints: { "gitlibIssue/v1": issue.issue },
          ...(issue.closed && issue.triage
            ? { suppressions: [{ kind: "external", status: "accepted", ...(issue.triage.reason ? { justification: issue.triage.reason } : {}) }] }
            : {}),
          properties: {
            kind: issue.kind,
            issue: issue.handle,
            state: issue.state,
            severity: issue.severity,
            firstSeen: issue.firstSeen,
            ...(issue.package ? { package: issue.package } : {}),
            ...(issue.triage ? { triage: issue.triage } : {}),
            ...(issue.tags.length > 0 ? { tags: issue.tags } : {}),
          },
        };
      }),
      properties: { repository: paths.get(copy)?.path ?? copy },
    };
  });
  const value = { $schema: "https://json.schemastore.org/sarif-2.1.0.json", version: "2.1.0", runs };
  return finish(scrub, value, { fileName: `${scopeName(ctx, scope)}.sarif`, mediaType: "application/sarif+json" }, (scrubbed) => `${JSON.stringify(scrubbed, null, 2)}\n`);
}

/** Findings of `scope` in `format`. */
export function findingsExport(ctx: IdentityContext, scope: FindingsScope, format: FindingsFormat, scrub: ExportScrubber): ExportFile {
  return format === "sarif" ? findingsSarif(ctx, scope, scrub) : format === "csv" ? findingsCsv(ctx, scope, scrub) : findingsJson(ctx, scope, scrub);
}

// ---- triage as OpenVEX ----

export const OPENVEX_CONTEXT = "https://openvex.dev/ns/v0.2.0";

/** A repository as an OpenVEX product: a generic purl of its path (each segment encoded). */
export const repositoryProduct = (path: string): string => `pkg:generic/${path.split("/").filter(Boolean).map(encodeURIComponent).join("/")}`;

export interface OpenVexOptions {
  /** The statements in force at this time, as gitlib had them recorded by then. Default: now. */
  asOf?: string;
}

/**
 * The OpenVEX statements made on the dependency issues of the copies in `scope`: one per issue and repository, the one
 * in force (a statement scoped to the copy over the lineage's). The vulnerability is named by its display id with the
 * other ids of its alias group as aliases; the product is the repository, with the package as a subcomponent. Code and
 * infrastructure statements are not vulnerabilities: they are in the JSON export.
 */
export function openVexExport(ctx: IdentityContext, scope: FindingsScope, scrub: ExportScrubber, options: OpenVexOptions = {}): ExportFile {
  const { db } = ctx;
  const read = readerOf(db);
  const lineages = copyLineages(read);
  const paths = localCopies(read);
  const merges = currentMerges(db);
  const at = options.asOf;
  const groups = groupsWithCorrections(db, at === undefined ? {} : { asOf: at });
  const copies = (scope.copy === null ? [...watchedCopies(read).keys()].sort(compareText) : [scope.copy]).filter((copy) => lineages.has(copy));
  const statements: Record<string, unknown>[] = [];
  for (const copy of copies) {
    const repository = paths.get(copy)?.path ?? copy;
    const lineage = lineages.get(copy)!.lineage_root;
    // Every dependency issue of the lineage (statements outlive the issue's presence at a tip), and the versions the
    // issues at followed commits have now.
    const keys = db.read(
      (conn) => (conn.prepare("SELECT issue FROM issues WHERE lineage_root = ? AND kind = 'dependency'").all(lineage) as { issue: string }[]).map((row) => row.issue),
    );
    const canonical = [...new Set(keys.map((key) => canonicalIssue(merges, key)))];
    const records = issuesByKey(db, canonical);
    const current = new Map(copyIssues(ctx, copy, { history: false }).issues.map((issue) => [issue.issue, issue]));
    const inForce = statementsInForce(db, canonical, at === undefined ? {} : { validAt: at, asOf: at });
    for (const issue of canonical.sort(compareText)) {
      const statement = statementFor(inForce, issue, copy);
      const record = records.get(issue);
      if (!statement || !record) continue;
      const parts = record.parts as unknown as DependencyIssueParts;
      const group = groups.find((entry) => entry.ids.includes(parts.advisory));
      const shown = current.get(issue);
      const ids = shown ? [...new Set(shown.vulnerabilities.flatMap((vulnerability) => vulnerability.ids))] : (group?.ids ?? [parts.advisory]);
      const name = shown?.displayId ?? group?.displayId ?? parts.advisory;
      const versions = shown?.versions ?? [];
      const subcomponents = parts.package.startsWith("pkg:")
        ? versions.length > 0
          ? versions.map((version) => ({ "@id": `${parts.package}@${encodeURIComponent(version)}` }))
          : [{ "@id": parts.package }]
        : [];
      statements.push({
        vulnerability: { name, ...(ids.filter((id) => id !== name).length > 0 ? { aliases: ids.filter((id) => id !== name).sort(compareText) } : {}) },
        timestamp: statement.recordedAt,
        products: [{ "@id": repositoryProduct(repository), ...(subcomponents.length > 0 ? { subcomponents } : {}) }],
        status: statement.status,
        ...(statement.justification ? { justification: statement.justification } : {}),
        ...(statement.reason && statement.status === "not_affected" ? { impact_statement: statement.reason } : {}),
        ...(statement.reason && statement.status === "affected" ? { action_statement: statement.reason } : {}),
        ...(statement.reason && (statement.status === "fixed" || statement.status === "under_investigation") ? { status_notes: statement.reason } : {}),
      });
    }
  }
  if (statements.length === 0) {
    throw new AppsecExportError(
      `No triage statement on a dependency issue ${at === undefined ? "is in force" : `was in force at ${at}`}${scope.copy === null ? "" : " in this repository"}: an OpenVEX document needs at least one.`,
    );
  }
  const timestamp = at ?? db.now().toISOString();
  const id = createHash("sha256").update(JSON.stringify({ scope: scope.copy, timestamp, statements })).digest("hex");
  const value = {
    "@context": OPENVEX_CONTEXT,
    "@id": `https://gitlib.invalid/vex/${id}`,
    author: "gitlib",
    role: "Document creator",
    timestamp,
    version: 1,
    tooling: "gitlib appsec",
    statements,
  };
  return finish(scrub, value, { fileName: `${scopeName(ctx, scope)}.openvex.json`, mediaType: "application/json" }, (scrubbed) => `${JSON.stringify(scrubbed, null, 2)}\n`);
}
