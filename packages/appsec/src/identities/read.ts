import type { DatabaseSync } from "node:sqlite";
import type { AppsecDatabase } from "../db/database.js";
import { readAsOf, type AsOfQuery, type FactTable } from "../db/facts.js";
import { COPY_LINEAGES, COPY_REMOTES, FORGE_COPIES, LOCAL_COPIES, REF_OBSERVATIONS, RELEASES, WATCHED_COPIES, type ReleaseSource } from "./schema.js";

/** Reads a fact table as of a time: from `AppsecDatabase` (its own read-only connection) or an open transaction. */
export type FactReader = <Row>(spec: FactTable, query?: AsOfQuery) => Row[];

export const readerOf = (source: AppsecDatabase | DatabaseSync): FactReader =>
  "readAsOf" in source
    ? <Row>(spec: FactTable, query?: AsOfQuery) => source.readAsOf<Row>(spec, query)
    : <Row>(spec: FactTable, query?: AsOfQuery) => readAsOf<Row>(source, spec, query);

interface Recorded {
  recorded_at: string;
}

export interface LocalCopyRow extends Recorded {
  copy: string;
  path: string;
}

export interface ForgeCopyRow extends Recorded {
  copy: string;
  provider: string;
  host: string;
  repo_id: number;
  slug: string;
  default_branch: string | null;
  web_url: string | null;
}

export interface CopyRemoteRow extends Recorded {
  copy: string;
  remote: string;
  forge_copy: string;
}

export interface CopyLineageRow extends Recorded {
  copy: string;
  lineage_root: string;
  default_branch: string;
  /** JSON array of commit ids. */
  roots: string;
}

export interface WatchedRow extends Recorded {
  copy: string;
}

export interface RefRow extends Recorded {
  copy: string;
  ref: string;
  commit_sha: string;
}

export interface ReleaseRow extends Recorded {
  copy: string;
  tag: string;
  source: ReleaseSource;
  shipped_at: string;
  approximate: number;
  forge_release_id: number | null;
}

const byCopy = <Row extends { copy: string }>(rows: Row[]): Map<string, Row> => new Map(rows.map((row) => [row.copy, row]));

/** Where every local copy gitlib knows is now (watched or not), as of `asOf`. */
export const localCopies = (read: FactReader, asOf?: AsOfQuery["asOf"]) =>
  byCopy(read<LocalCopyRow>(LOCAL_COPIES, asOf === undefined ? {} : { asOf }));

/** The watched list as of `asOf`, oldest-keyed first. */
export const watchedCopies = (read: FactReader, asOf?: AsOfQuery["asOf"]) =>
  byCopy(read<WatchedRow>(WATCHED_COPIES, asOf === undefined ? {} : { asOf }));

export const copyLineages = (read: FactReader, asOf?: AsOfQuery["asOf"]) =>
  byCopy(read<CopyLineageRow>(COPY_LINEAGES, asOf === undefined ? {} : { asOf }));

export const forgeCopies = (read: FactReader, asOf?: AsOfQuery["asOf"]) =>
  byCopy(read<ForgeCopyRow>(FORGE_COPIES, asOf === undefined ? {} : { asOf }));

/** The remotes of one local copy that are linked to a forge repository. */
export const remotesOf = (read: FactReader, copy: string, asOf?: AsOfQuery["asOf"]) =>
  read<CopyRemoteRow>(COPY_REMOTES, { where: "copy = ?", params: [copy], ...(asOf === undefined ? {} : { asOf }) });

/** The refs of one copy that are there (not gone), by full ref name. */
export const refsOf = (read: FactReader, copy: string, asOf?: AsOfQuery["asOf"]) =>
  new Map(
    read<RefRow>(REF_OBSERVATIONS, { where: "copy = ?", params: [copy], ...(asOf === undefined ? {} : { asOf }) }).map((row) => [row.ref, row]),
  );

/** The release rows of one copy, every source, not retracted. */
export const releaseRowsOf = (read: FactReader, copy: string, asOf?: AsOfQuery["asOf"]) =>
  read<ReleaseRow>(RELEASES, { where: "copy = ?", params: [copy], ...(asOf === undefined ? {} : { asOf }) });
