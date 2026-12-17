// Rotation status (E8 step 3): where a committed secret stands, which you set on its issue. Each change is one `user`
// recording (source `gitlib triage`, like every triage decision) and one `secret_rotations` row, so the rows are the
// issue's rotation history. A secret is triaged by rotation, not by OpenVEX statements: it does not stop being a
// problem because a copy does not use it, only once it no longer works.

import type { Actor, AppsecDatabase } from "../db/database.js";
import { readAsOf } from "../db/facts.js";
import { isoTime } from "../db/time.js";
import { TRIAGE_SOURCE } from "../issues/aliases.js";
import { issueHandle } from "../issues/keys.js";
import { AppsecTriageError, canonicalIssue, currentMerges, issuesByKey } from "../issues/triage.js";
import { ROTATION_STATUSES, SECRET_ROTATIONS, type RotationStatus } from "./schema.js";

export interface RotationInput {
  status: RotationStatus;
  /** Your words: what was rotated and where, or why it is not a secret (required for `not_a_secret`). */
  reason?: string | null;
  /** When it happened. Default: now (the recording's time). Earlier is backdated, and shown as such; never later. */
  at?: Date | string | null;
}

export interface RotationWritten {
  /** The issue it was recorded on: the one given, or the issue that one is merged into. */
  issue: string;
  status: RotationStatus;
  recordedAt: string;
  validFrom: string;
  backdated: boolean;
}

/** A rotation status as recorded. */
export interface SecretRotation {
  issue: string;
  status: RotationStatus;
  reason: string | null;
  validFrom: string;
  actor: Actor;
  recordedAt: string;
  /** It says it happened before it was entered (time model decision 4). */
  backdated: boolean;
}

const cleanReason = (reason: string | null | undefined): string | null => {
  const text = reason?.trim() ?? "";
  return text === "" ? null : text.slice(0, 2_000);
};

/** Words for each status, as the pages and the CLI show them. */
export const ROTATION_WORDS: Record<RotationStatus, string> = {
  not_rotated: "not rotated",
  in_progress: "rotation in progress",
  rotated: "rotated",
  not_a_secret: "not a secret",
};

/**
 * Sets the rotation status of a secret issue (or of the issue it is merged into). One `user` recording; the status
 * holds from `at` (default now) until the next one.
 */
export function setRotation(db: AppsecDatabase, issueKey: string, input: RotationInput, options: { actor: Actor }): RotationWritten {
  if (!(ROTATION_STATUSES as readonly string[]).includes(input.status)) {
    throw new AppsecTriageError(`${JSON.stringify(input.status)} is not a rotation status: use ${ROTATION_STATUSES.join(", ")}.`);
  }
  const reason = cleanReason(input.reason);
  if (input.status === "not_a_secret" && reason === null) throw new AppsecTriageError("Say why it is not a secret: a test value, a placeholder, a revoked example…");
  const at = input.at ? isoTime(input.at) : null;
  return db.record({ kind: "user", actor: options.actor, source: TRIAGE_SOURCE, detail: { action: "rotation", issue: issueKey, status: input.status } }, (facts) => {
    const issue = issuesByKey(facts.db, [canonicalIssue(currentMerges(facts.db), issueKey)]).values().next().value;
    if (!issue) throw new AppsecTriageError(`There is no issue ${issueHandle(issueKey)}.`);
    if (issue.kind !== "secret") throw new AppsecTriageError(`Issue ${issueHandle(issue.issue)} is not a secret: only secrets have a rotation status.`);
    const validFrom = at ?? facts.recording.recordedAt;
    if (validFrom > facts.recording.recordedAt) throw new AppsecTriageError("A rotation can't be dated in the future: set it when it has happened.");
    facts.insert(SECRET_ROTATIONS.table, { issue: issue.issue, status: input.status, reason, valid_from: validFrom });
    return { issue: issue.issue, status: input.status, recordedAt: facts.recording.recordedAt, validFrom, backdated: validFrom < facts.recording.recordedAt };
  }).result;
}

interface RotationRow {
  issue: string;
  status: RotationStatus;
  reason: string | null;
  valid_from: string;
  recorded_at: string;
  actor: string;
}

const toRotation = (row: RotationRow): SecretRotation => ({
  issue: row.issue,
  status: row.status,
  reason: row.reason,
  validFrom: row.valid_from,
  actor: row.actor as Actor,
  recordedAt: row.recorded_at,
  backdated: row.valid_from < row.recorded_at,
});

/** The rotation status in force on each of `issues` (as gitlib knows it now, or as of `asOf`), by issue. */
export function currentRotations(db: AppsecDatabase, issues: readonly string[], options: { asOf?: string } = {}): Map<string, SecretRotation> {
  if (issues.length === 0) return new Map();
  const rows = db.read((conn) => {
    const ids = readAsOf<{ id: number }>(conn, SECRET_ROTATIONS, { keys: { issue: [...new Set(issues)] }, ...(options.asOf ? { asOf: options.asOf } : {}) }).map((row) => row.id);
    return conn
      .prepare(
        `SELECT rotation.*, recording.recorded_at AS recorded_at, recording.actor AS actor
         FROM ${SECRET_ROTATIONS.table} rotation JOIN recordings recording ON recording.id = rotation.recording_id
         WHERE rotation.id IN (SELECT value FROM json_each(?))`,
      )
      .all(JSON.stringify(ids)) as unknown as RotationRow[];
  });
  return new Map(rows.map((row) => [row.issue, toRotation(row)]));
}

/** Every rotation status set on `issues`, oldest first: their rotation history. */
export function rotationHistory(db: AppsecDatabase, issues: readonly string[]): SecretRotation[] {
  if (issues.length === 0) return [];
  return db.read((conn) =>
    (
      conn
        .prepare(
          `SELECT rotation.*, recording.recorded_at AS recorded_at, recording.actor AS actor
           FROM ${SECRET_ROTATIONS.table} rotation JOIN recordings recording ON recording.id = rotation.recording_id
           WHERE rotation.issue IN (SELECT value FROM json_each(?)) ORDER BY recording.recorded_at, rotation.id`,
        )
        .all(JSON.stringify([...new Set(issues)])) as unknown as RotationRow[]
    ).map(toRotation),
  );
}
