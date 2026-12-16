import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { GitLibError } from "@gitlib/core";
import { isoTime } from "./time.js";

export class AppsecFactError extends GitLibError {}

/**
 * Appsec's tables are fact tables unless they are one of these: the purge gate, derived data, or leases. Derived
 * tables (precomputed "current" tables, caches) can be deleted and rebuilt from the facts at any time, so they are not
 * append-only; name them `derived_…`. Lease tables hold who is working on what right now (a scan of one copy, say), a
 * claim that lapses on its own: coordination between the CLI and the web server, never history, so name them
 * `lease_…`. Every other table must get `appendOnlySql`, or its migration fails.
 */
export const PURGE_GATE_TABLE = "purge_in_progress";
export const DERIVED_TABLE_PREFIX = "derived_";
export const LEASE_TABLE_PREFIX = "lease_";
/**
 * The table that holds scan leases (created by appsec migration 4): who is scanning which copy now. Not a fact: a
 * claim lapses on its own, so it is a `lease_…` table, outside the append-only rules.
 */
export const SCAN_LEASES_TABLE = `${LEASE_TABLE_PREFIX}scans`;

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

/** `name` if it is a plain lowercase SQL identifier; these helpers build SQL from table and column names. */
export function sqlIdentifier(name: string, what = "name"): string {
  if (!IDENTIFIER.test(name)) throw new AppsecFactError(`${JSON.stringify(name)} is not a usable ${what}: use lowercase letters, digits and _.`);
  return name;
}

const noUpdateTrigger = (table: string) => `${table}_no_update`;
const noDeleteTrigger = (table: string) => `${table}_no_delete`;

/**
 * The triggers that make `table` append-only, for use in a migration right after its `CREATE TABLE`. Updates are
 * always refused. Deletes are refused unless a purge is running (`AppsecDatabase.purge`, the one recorded way to
 * delete facts).
 *
 * `INSERT OR REPLACE` deletes the row it replaces without firing delete triggers unless `recursive_triggers` is on,
 * which `AppsecDatabase` turns on for every connection; any other writer must do the same.
 *
 * Shipped migrations contain this SQL, so never change what it returns: change triggers with a new migration.
 */
export function appendOnlySql(table: string): string {
  const name = sqlIdentifier(table, "table name");
  return `
    CREATE TRIGGER ${noUpdateTrigger(name)} BEFORE UPDATE ON ${name}
    BEGIN SELECT RAISE(ABORT, '${name} is append-only: record a new row instead of changing one'); END;
    CREATE TRIGGER ${noDeleteTrigger(name)} BEFORE DELETE ON ${name}
    WHEN NOT EXISTS (SELECT 1 FROM ${PURGE_GATE_TABLE})
    BEGIN SELECT RAISE(ABORT, '${name} is append-only: rows are removed only by a recorded purge'); END;
  `;
}

const isExempt = (table: string) => table === PURGE_GATE_TABLE || table.startsWith(DERIVED_TABLE_PREFIX) || table.startsWith(LEASE_TABLE_PREFIX);

/** True when `table` has the triggers `appendOnlySql` adds. */
export function isAppendOnly(db: DatabaseSync, table: string): boolean {
  const found = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ? AND name IN (?, ?)")
    .all(table, noUpdateTrigger(table), noDeleteTrigger(table));
  return found.length === 2;
}

/**
 * What is wrong with the schema's fact tables, or nothing. Every table but the purge gate, `derived_…` and `lease_…`
 * tables must be append-only, and every fact table but `recordings` must have an `id` and a `recording_id` (the recording
 * that wrote the row, which holds its recorded time). The migrations runner applies this to every migration.
 */
export function factTableProblems(db: DatabaseSync): string[] {
  const tables = (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name").all() as {
      name: string;
    }[]
  ).map((row) => row.name);
  const problems: string[] = [];
  for (const table of tables) {
    if (isExempt(table)) continue;
    if (!isAppendOnly(db, table)) {
      problems.push(
        `${table} is not append-only: add appendOnlySql("${table}"), or name it ${DERIVED_TABLE_PREFIX}… if it is derived data (${LEASE_TABLE_PREFIX}… for leases)`,
      );
    }
    if (table === "recordings") continue;
    const columns = new Set((db.prepare(`PRAGMA table_info(${sqlIdentifier(table)})`).all() as { name: string }[]).map((c) => c.name));
    for (const column of ["id", "recording_id"]) {
      if (!columns.has(column)) problems.push(`${table} has no ${column} column, which every fact table needs`);
    }
    if (columns.has("recorded_at")) problems.push(`${table} has a recorded_at column: a fact's recorded time is its recording's`);
  }
  return problems;
}

/** How to read one fact table "as of" a time. */
export interface FactTable {
  table: string;
  /** Columns that together say what a row is about. The newest row per key is what gitlib believed. */
  key: readonly string[];
  /** A 0/1 column: when the newest row for a key has 1, the fact was withdrawn and the key is left out. */
  retracted?: string;
  /**
   * Valid-time columns, for facts true over a wall-clock interval (suppressions, refs, policies): `from` is when it
   * starts to hold, `to` when it stops, NULL for no end. Facts about code are valid at a commit and have none.
   */
  valid?: { from: string; to: string };
}

export interface AsOfQuery {
  /** Recorded time: read what gitlib believed then. Default: everything recorded so far. */
  asOf?: Date | string;
  /** Valid time: keep only facts in force then. Needs `FactTable.valid`. Default: no filter. */
  validAt?: Date | string;
  /**
   * Extra SQL condition on the fact's columns, applied to the newest row per key (not before choosing it), so
   * `status = ?` means "the newest row for the key says so". Unqualified column names refer to the fact table.
   */
  where?: string;
  params?: readonly SQLInputValue[];
  /**
   * Equality conditions on key columns (`{ copy: "local:…" }`), applied before the newest row per key is chosen.
   * Because they name key columns, every row of a key is either in or out, so the answer is the same as with `where`,
   * but only those keys' rows are ranked: use it to read one thing's facts from a large table. A list of strings or
   * numbers (`{ occurrence: [...] }`) means any of them.
   */
  keys?: Readonly<Record<string, SQLInputValue | readonly (string | number)[]>>;
}

function checkedSpec(spec: FactTable) {
  if (spec.key.length === 0) throw new AppsecFactError(`${spec.table} needs at least one key column.`);
  return {
    table: sqlIdentifier(spec.table, "table name"),
    key: spec.key.map((column) => `fact.${sqlIdentifier(column, "column name")}`).join(", "),
    retracted: spec.retracted === undefined ? undefined : sqlIdentifier(spec.retracted, "column name"),
    valid: spec.valid && { from: sqlIdentifier(spec.valid.from, "column name"), to: sqlIdentifier(spec.valid.to, "column name") },
  };
}

/** Builds the query for both the parameterised reads and the `*_current` views. */
function asOfQuery(
  spec: FactTable,
  asOf: string | null,
  validAt: string | null,
  where: string | undefined,
  keyColumns: readonly { column: string; list: boolean }[] = [],
): string {
  const { table, key, retracted, valid } = checkedSpec(spec);
  const scope = [
    ...(asOf === null ? [] : [`recording.recorded_at <= ${asOf}`]),
    ...keyColumns.map(({ column, list }) => {
      if (!spec.key.includes(column)) throw new AppsecFactError(`${column} is not a key column of ${table}, so it cannot narrow which keys are read.`);
      return list ? `fact.${sqlIdentifier(column, "column name")} IN (SELECT value FROM json_each(?))` : `fact.${sqlIdentifier(column, "column name")} = ?`;
    }),
  ];
  const conditions = ["ranked.newest = 1"];
  if (retracted) conditions.push(`fact.${retracted} = 0`);
  if (validAt !== null) {
    if (!valid) throw new AppsecFactError(`${table} has no valid-time columns, so it cannot be read at a valid time.`);
    conditions.push(`fact.${valid.from} <= ${validAt}`, `(fact.${valid.to} IS NULL OR fact.${valid.to} > ${validAt})`);
  }
  if (where !== undefined) conditions.push(`(${where})`);
  return `
    WITH ranked AS (
      SELECT fact.id AS fact_id, recording.recorded_at AS recorded_at,
             ROW_NUMBER() OVER (PARTITION BY ${key} ORDER BY recording.recorded_at DESC, fact.id DESC) AS newest
      FROM ${table} fact JOIN recordings recording ON recording.id = fact.recording_id
      ${scope.length === 0 ? "" : `WHERE ${scope.join(" AND ")}`}
    )
    SELECT fact.*, ranked.recorded_at AS recorded_at
    FROM ranked JOIN ${table} fact ON fact.id = ranked.fact_id
    WHERE ${conditions.join(" AND ")}
    ORDER BY ${key}, fact.id`;
}

/**
 * SQL and parameters for "what gitlib believed at `asOf` about `spec.table`, in force at `validAt`": for each key,
 * the newest row whose recording is at or before `asOf`, unless that row is a retraction, then the valid-time and
 * `where` filters. Rows come back with every fact column plus `recorded_at`, ordered by key.
 */
export function asOfSql(spec: FactTable, query: AsOfQuery = {}): { sql: string; params: SQLInputValue[] } {
  const params: SQLInputValue[] = [];
  let asOf: string | null = null;
  let validAt: string | null = null;
  if (query.asOf !== undefined) {
    asOf = "?";
    params.push(isoTime(query.asOf));
  }
  const keyColumns = Object.entries(query.keys ?? {}).map(([column, value]) => ({ column, list: Array.isArray(value) }));
  params.push(...Object.values(query.keys ?? {}).map((value) => (Array.isArray(value) ? JSON.stringify(value) : (value as SQLInputValue))));
  if (query.validAt !== undefined) {
    validAt = "?";
    const time = isoTime(query.validAt);
    params.push(time, time);
  }
  if (query.params && query.where === undefined) throw new AppsecFactError("params were given without a where condition.");
  params.push(...(query.params ?? []));
  return { sql: asOfQuery(spec, asOf, validAt, query.where, keyColumns), params };
}

/** Runs `asOfSql` on `db`. `AppsecDatabase.readAsOf` does this on a read-only connection. */
export function readAsOf<Row = Record<string, SQLInputValue>>(db: DatabaseSync, spec: FactTable, query: AsOfQuery = {}): Row[] {
  const { sql, params } = asOfSql(spec, query);
  return db.prepare(sql).all(...params) as Row[];
}

/** SQLite's current time in the stored form, for views (which cannot take parameters). */
const SQL_NOW = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";

/**
 * `CREATE VIEW <table>_current`: as of now (everything recorded, even past a clock that stepped back) and, for
 * tables with valid time, in force now. For use in a migration after the table and `appendOnlySql`. As with
 * `appendOnlySql`, shipped migrations contain this SQL: change a view with a new migration.
 */
export function currentViewSql(spec: FactTable): string {
  const table = sqlIdentifier(spec.table, "table name");
  return `CREATE VIEW ${table}_current AS ${asOfQuery(spec, null, spec.valid ? SQL_NOW : null, undefined)};`;
}
