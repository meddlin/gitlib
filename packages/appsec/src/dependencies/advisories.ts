// OSV advisory versions (docs/appsec-time-model.md, "Fact types" and "Matching").
//
// OSV publishes only the current version of each advisory, so gitlib keeps its own history: every distinct version a
// match run's output carried, from the first time gitlib saw it. A record identical to one already held adds
// nothing. A version older than the newest held (`modified` earlier) is not stored either: it comes from an older
// database snapshot (the runner refreshes each ecosystem on its own, and one advisory can sit in several), and
// storing it would make the newest row for the advisory an older version. So, read "as of" T, an advisory is the
// newest version gitlib had seen by T.

import { createHash } from "node:crypto";
import type { AppsecDatabase, FactWriter } from "../db/database.js";
import type { AsOfQuery } from "../db/facts.js";
import { isoTime } from "../db/time.js";
import { isRecord } from "../scan-runner/contract.js";
import { ADVISORY_VERSIONS } from "./schema.js";
import { rateAdvisory, type OsvSeverity, type SeverityRating } from "./severity.js";

/** An OSV record, read: what advisory_versions stores beside the record itself. */
export interface OsvAdvisory {
  id: string;
  /** Stored form (ISO-8601 UTC, milliseconds). The record keeps OSV's own text. */
  modified: string;
  published: string | null;
  withdrawn: string | null;
  /** Other ids for the same vulnerability, sorted, without `id`. These join vulnerability groups. */
  aliases: string[];
  /** Ids of related but different vulnerabilities. Kept as data; never joins a group. */
  related: string[];
  summary: string | null;
  severity: OsvSeverity[];
  /** `database_specific.severity`, GitHub's label (LOW, MODERATE, HIGH, CRITICAL). */
  severityLabel: string | null;
  /** SHA-256 of the record as canonical JSON (keys sorted). */
  recordSha256: string;
  record: Record<string, unknown>;
}

/** An advisory version gitlib holds. */
export interface AdvisoryVersion extends OsvAdvisory {
  /** Worked out from the record when read (severity.ts). */
  rating: SeverityRating;
  /** When gitlib first saw this version. */
  recordedAt: string;
  recordingId: number;
}

/** JSON with object keys sorted at every level, so equal records give equal text. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    isRecord(item) ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]])) : item,
  );
}

/** Code-unit order: the same on every machine, unlike localeCompare. */
const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const textOrNull = (value: unknown): string | null => (typeof value === "string" && value.trim() !== "" ? value : null);

function timeOrNull(value: unknown): string | null | undefined {
  const text = textOrNull(value);
  if (text === null) return null;
  try {
    return isoTime(text);
  } catch {
    return undefined;
  }
}

function idList(value: unknown, without: string): string[] {
  if (!Array.isArray(value)) return [];
  const ids = value.filter((item): item is string => typeof item === "string" && item.trim() !== "" && item !== without);
  return [...new Set(ids)].sort(compareText);
}

/**
 * Reads one OSV record, or returns null when it has no id or no readable `modified` time (OSV requires both), or a
 * `published` or `withdrawn` that is not a time.
 */
export function readOsvRecord(value: unknown): OsvAdvisory | null {
  if (!isRecord(value)) return null;
  const id = textOrNull(value.id);
  const modified = timeOrNull(value.modified);
  const published = timeOrNull(value.published);
  const withdrawn = timeOrNull(value.withdrawn);
  if (id === null || !modified || published === undefined || withdrawn === undefined) return null;
  const severity: OsvSeverity[] = Array.isArray(value.severity)
    ? value.severity.flatMap((entry) =>
        isRecord(entry) && typeof entry.type === "string" && typeof entry.score === "string" ? [{ type: entry.type, score: entry.score }] : [],
      )
    : [];
  return {
    id,
    modified,
    published,
    withdrawn,
    aliases: idList(value.aliases, id),
    related: idList(value.related, id),
    summary: textOrNull(value.summary),
    severity,
    severityLabel: isRecord(value.database_specific) ? textOrNull(value.database_specific.severity) : null,
    recordSha256: createHash("sha256").update(canonicalJson(value)).digest("hex"),
    record: value,
  };
}

/** What `writeAdvisoryVersions` did with the records it was given. */
export interface AdvisoryWriteSummary {
  /** Ids that got a new version. */
  stored: string[];
  /** Ids whose record was identical to a version already held. */
  unchanged: string[];
  /** Ids whose record was older than the newest version held. */
  stale: string[];
  /** Records without a readable id or modified time. */
  unreadable: number;
}

/**
 * Stores the versions among `records` that gitlib does not hold yet, in the recording `facts` belongs to. Used by
 * match runs, whose output carries each advisory's full record; an advisory sync would use it the same way.
 */
export function writeAdvisoryVersions(facts: FactWriter, records: readonly unknown[]): AdvisoryWriteSummary {
  const summary: AdvisoryWriteSummary = { stored: [], unchanged: [], stale: [], unreadable: 0 };
  const distinct = new Map<string, OsvAdvisory>();
  for (const value of records) {
    const advisory = readOsvRecord(value);
    if (advisory === null) summary.unreadable++;
    else distinct.set(`${advisory.id}\u0000${advisory.recordSha256}`, advisory);
  }
  // Oldest first, so when one run carries two versions of an advisory the newer is written last and is the newest row.
  const ordered = [...distinct.values()].sort(
    (a, b) => compareText(a.id, b.id) || compareText(a.modified, b.modified) || compareText(a.recordSha256, b.recordSha256),
  );
  const held = facts.db.prepare("SELECT 1 FROM advisory_versions WHERE advisory_id = ? AND record_sha256 = ?");
  const newest = facts.db.prepare("SELECT MAX(modified) AS modified FROM advisory_versions WHERE advisory_id = ?");
  const note = (list: string[], id: string) => {
    if (!list.includes(id)) list.push(id);
  };
  for (const advisory of ordered) {
    if (held.get(advisory.id, advisory.recordSha256)) {
      note(summary.unchanged, advisory.id);
      continue;
    }
    const newestModified = (newest.get(advisory.id) as { modified: string | null }).modified;
    if (newestModified !== null && advisory.modified < newestModified) {
      note(summary.stale, advisory.id);
      continue;
    }
    facts.insert(ADVISORY_VERSIONS.table, {
      advisory_id: advisory.id,
      record_sha256: advisory.recordSha256,
      modified: advisory.modified,
      published: advisory.published,
      withdrawn: advisory.withdrawn,
      aliases: JSON.stringify(advisory.aliases),
      related: JSON.stringify(advisory.related),
      summary: advisory.summary,
      severity: JSON.stringify(advisory.severity),
      severity_label: advisory.severityLabel,
      record: JSON.stringify(advisory.record),
    });
    note(summary.stored, advisory.id);
  }
  return summary;
}

interface AdvisoryRow {
  advisory_id: string;
  record_sha256: string;
  modified: string;
  published: string | null;
  withdrawn: string | null;
  aliases: string;
  related: string;
  summary: string | null;
  severity: string;
  severity_label: string | null;
  record: string;
  recorded_at: string;
  recording_id: number;
}

function toAdvisoryVersion(row: AdvisoryRow): AdvisoryVersion {
  const severity = JSON.parse(row.severity) as OsvSeverity[];
  return {
    id: row.advisory_id,
    modified: row.modified,
    published: row.published,
    withdrawn: row.withdrawn,
    aliases: JSON.parse(row.aliases) as string[],
    related: JSON.parse(row.related) as string[],
    summary: row.summary,
    severity,
    severityLabel: row.severity_label,
    recordSha256: row.record_sha256,
    record: JSON.parse(row.record) as Record<string, unknown>,
    rating: rateAdvisory(severity, row.severity_label),
    recordedAt: row.recorded_at,
    recordingId: Number(row.recording_id),
  };
}

export interface AdvisoriesQuery extends Pick<AsOfQuery, "asOf"> {
  /** Only these advisory ids. Default: every advisory held. */
  ids?: readonly string[];
}

/** Each advisory as gitlib knew it at `query.asOf` (default: now): its newest version recorded by then. */
export function advisoriesAsOf(db: AppsecDatabase, query: AdvisoriesQuery = {}): AdvisoryVersion[] {
  const filter = query.ids === undefined ? {} : { where: "advisory_id IN (SELECT value FROM json_each(?))", params: [JSON.stringify(query.ids)] };
  return db.readAsOf<AdvisoryRow>(ADVISORY_VERSIONS, { asOf: query.asOf, ...filter }).map(toAdvisoryVersion);
}

/** One advisory as gitlib knew it at `query.asOf`, or null if it had not seen it by then. */
export function getAdvisory(db: AppsecDatabase, id: string, query: Pick<AsOfQuery, "asOf"> = {}): AdvisoryVersion | null {
  return advisoriesAsOf(db, { ...query, ids: [id] })[0] ?? null;
}

/** Every version of an advisory gitlib has held, oldest first. */
export function advisoryHistory(db: AppsecDatabase, id: string): AdvisoryVersion[] {
  return db.read((conn) =>
    (
      conn
        .prepare(
          `SELECT version.*, recording.recorded_at AS recorded_at
           FROM advisory_versions version JOIN recordings recording ON recording.id = version.recording_id
           WHERE version.advisory_id = ? ORDER BY recording.recorded_at, version.id`,
        )
        .all(id) as unknown as AdvisoryRow[]
    ).map(toAdvisoryVersion),
  );
}
