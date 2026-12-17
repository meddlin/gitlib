// Your corrections to advisory aliases (E6 step 2, docs/appsec-identities.md "Vulnerabilities"): "these two are the
// same vulnerability" or "these are different", recorded as facts and applied wherever vulnerability groups are worked
// out, as of the same time, ahead of the feed's aliases.

import { GitLibError } from "@gitlib/core";
import type { Actor, AppsecDatabase } from "../db/database.js";
import type { AsOfQuery } from "../db/facts.js";
import { vulnerabilityGroupsAsOf, type AliasCorrection, type VulnerabilityGroup } from "../dependencies/groups.js";
import { ALIAS_CORRECTIONS } from "./schema.js";

export class AppsecAliasError extends GitLibError {}

/** The source of every triage recording: your decisions about issues and advisories. */
export const TRIAGE_SOURCE = "gitlib triage";

/** A correction as recorded, with who made it and when. */
export interface RecordedAliasCorrection extends AliasCorrection {
  reason: string | null;
  recordedAt: string;
  recordingId: number;
}

interface CorrectionRow {
  advisory_a: string;
  advisory_b: string;
  kind: "same" | "different";
  reason: string | null;
  recorded_at: string;
  recording_id: number;
}

/** The corrections in force at `asOf` (default: now), oldest first: the order groups apply them in. */
export function aliasCorrectionsAsOf(db: AppsecDatabase, query: Pick<AsOfQuery, "asOf"> = {}): RecordedAliasCorrection[] {
  return db
    .readAsOf<CorrectionRow>(ALIAS_CORRECTIONS, query.asOf === undefined ? {} : { asOf: query.asOf })
    .sort((a, b) => (a.recorded_at < b.recorded_at ? -1 : a.recorded_at > b.recorded_at ? 1 : 0))
    .map((row) => ({
      kind: row.kind,
      ids: [row.advisory_a, row.advisory_b] as const,
      reason: row.reason,
      recordedAt: row.recorded_at,
      recordingId: Number(row.recording_id),
    }));
}

/** Every vulnerability group at `asOf` (default: now), with the corrections in force then. */
export function groupsWithCorrections(db: AppsecDatabase, query: Pick<AsOfQuery, "asOf"> = {}): VulnerabilityGroup[] {
  return vulnerabilityGroupsAsOf(db, { ...query, corrections: aliasCorrectionsAsOf(db, query) });
}

const ADVISORY_ID = /^[A-Za-z][A-Za-z0-9._:-]{1,99}$/;

function advisoryId(value: string): string {
  const id = value.trim();
  if (!ADVISORY_ID.test(id)) throw new AppsecAliasError(`${JSON.stringify(value)} is not an advisory id (CVE-…, GHSA-…, PYSEC-…).`);
  return id;
}

function pair(a: string, b: string): [string, string] {
  const first = advisoryId(a);
  const second = advisoryId(b);
  if (first === second) throw new AppsecAliasError("Give two different advisory ids.");
  return first < second ? [first, second] : [second, first];
}

const cleanReason = (reason: string | null | undefined): string | null => {
  const text = reason?.trim() ?? "";
  return text === "" ? null : text.slice(0, 2_000);
};

/**
 * Records that advisories `a` and `b` are one vulnerability (`same`) or never one (`different`), whatever the feed's
 * aliases say. Replaces an earlier correction of the same pair.
 */
export function correctAliases(
  db: AppsecDatabase,
  a: string,
  b: string,
  kind: AliasCorrection["kind"],
  options: { actor: Actor; reason?: string | null },
): RecordedAliasCorrection {
  const [first, second] = pair(a, b);
  const reason = cleanReason(options.reason);
  const { recording } = db.record(
    { kind: "user", actor: options.actor, source: TRIAGE_SOURCE, detail: { action: `alias-${kind}`, advisories: [first, second] } },
    (facts) => facts.insert(ALIAS_CORRECTIONS.table, { advisory_a: first, advisory_b: second, kind, reason, retracted: 0 }),
  );
  return { kind, ids: [first, second], reason, recordedAt: recording.recordedAt, recordingId: recording.id };
}

/** Withdraws the correction of `a` and `b`, so the feed's aliases decide again. Throws when there is none. */
export function withdrawAliasCorrection(db: AppsecDatabase, a: string, b: string, options: { actor: Actor; reason?: string | null }): void {
  const [first, second] = pair(a, b);
  db.record(
    { kind: "user", actor: options.actor, source: TRIAGE_SOURCE, detail: { action: "alias-withdraw", advisories: [first, second] } },
    (facts) => {
      const current = facts.db
        .prepare(
          `SELECT kind FROM advisory_alias_corrections_current WHERE advisory_a = ? AND advisory_b = ?`,
        )
        .get(first, second) as { kind: string } | undefined;
      if (!current) throw new AppsecAliasError(`There is no correction of ${first} and ${second} to withdraw.`);
      facts.insert(ALIAS_CORRECTIONS.table, { advisory_a: first, advisory_b: second, kind: current.kind, reason: cleanReason(options.reason), retracted: 1 });
    },
  );
}
