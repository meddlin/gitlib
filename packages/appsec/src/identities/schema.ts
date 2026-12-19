import type { FactTable } from "../db/facts.js";

/**
 * The fact tables of E3 (identities and the watched list), created by appsec migration 2. Each spec says how to read
 * its table "as of" a time: the newest row per key is what gitlib believed. See docs/appsec-identities.md.
 */

/** Where each local copy is: one row when gitlib first sees the clone, and one per move it follows. */
export const LOCAL_COPIES: FactTable = { table: "local_copies", key: ["copy"] };

/** A repository on GitHub or GitLab, keyed by its numeric ID; a new row when its slug or default branch changes. */
export const FORGE_COPIES: FactTable = { table: "forge_copies", key: ["copy"] };

/** Which forge repository each remote of a local copy names; `unlinked` when the remote went or names none. */
export const COPY_REMOTES: FactTable = { table: "copy_remotes", key: ["copy", "remote"], retracted: "unlinked" };

/** Which lineage (first-parent root of the default branch) each copy belongs to. Not recorded without a root. */
export const COPY_LINEAGES: FactTable = { table: "copy_lineages", key: ["copy"] };

/** The watched list: adding a repo is a row, removing it is a row with `removed`. */
export const WATCHED_COPIES: FactTable = { table: "watched_copies", key: ["copy"], retracted: "removed" };

/**
 * The refs appsec follows on each copy, the default branch and every tag, and the commit each points at. A row when
 * gitlib first sees a ref, when it points somewhere new, and when it goes (`gone`, which also covers a branch that
 * stopped being the default). A ref is known to have moved somewhere between two syncs, which are recordings.
 */
export const REF_OBSERVATIONS: FactTable = { table: "ref_observations", key: ["copy", "ref"], retracted: "gone" };

/**
 * Releases and their ship time, one row per source (time model decision 2): `manual` (set by hand), `forge` (the
 * GitHub or GitLab release's time), `tag_date` (for a tag already there when gitlib first synced its copy, the
 * annotated tag's tagger date, else its commit's committer date; approximate) and `tag_seen` (when gitlib first saw
 * the tag; approximate). The ship time comes from the best source present, in that order, not from the newest row.
 * `tag_date` was added after v1.0 by appsec migration 10.
 */
export const RELEASES: FactTable = { table: "releases", key: ["copy", "tag", "source"], retracted: "retracted" };

/** In order of precedence: the first one a release has gives its ship time. */
export const RELEASE_SOURCES = ["manual", "forge", "tag_date", "tag_seen"] as const;
export type ReleaseSource = (typeof RELEASE_SOURCES)[number];
