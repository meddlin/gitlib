// Issue and occurrence keys (docs/appsec-identities.md, "Findings: issues and occurrences").
//
// Every kind of issue shares one table, so a key is a SHA-256 over the kind and the parts the identities doc lists for
// it, with the parts kept beside it as data. Never change what these hash: stored keys would stop matching. A new form
// gets a new prefix (`gitlib-issue-v2`), and the old keys stay valid.

import { createHash } from "node:crypto";
import { baseEcosystem } from "../dependencies/purl.js";
import type { IssueKind } from "./schema.js";

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** An issue's key: SHA-256 over its kind, lineage (null for secrets) and parts, in order. */
export function issueKey(kind: IssueKind, lineage: string | null, parts: readonly (string | number | null)[]): string {
  return sha256(`gitlib-issue-v1\n${JSON.stringify([kind, lineage, ...parts])}`);
}

/** An occurrence's key: SHA-256 over its kind, lineage and parts, in order. */
export function occurrenceKey(kind: IssueKind, lineage: string | null, parts: readonly (string | number | null)[]): string {
  return sha256(`gitlib-occurrence-v1\n${JSON.stringify([kind, lineage, ...parts])}`);
}

/** How many leading characters of a key the pages and the CLI show; any unique prefix of 6 or more is accepted. */
export const ISSUE_HANDLE_LENGTH = 12;
export const MIN_ISSUE_PREFIX = 6;
export const issueHandle = (issue: string): string => issue.slice(0, ISSUE_HANDLE_LENGTH);

/** What a dependency issue's key is made of, besides its lineage. */
export interface DependencyIssueParts {
  /** The manifest or lockfile, as a path in the repository (no leading slash); "" when Syft gave no location. */
  manifest: string;
  /** The package: its purl without version or qualifiers, or `osv:<ecosystem>/<name>` when no SBOM component matched. */
  package: string;
  /** The first advisory sorted into it. */
  advisory: string;
}

export const dependencyIssueKey = (lineage: string, parts: DependencyIssueParts): string =>
  issueKey("dependency", lineage, [parts.manifest, parts.package, parts.advisory]);

/**
 * The manifest a component was found in: the first of its Syft locations in sorted order, as a repository path. Syft
 * writes locations from the root of the scanned copy with a leading slash (`/services/api/package-lock.json`); a package
 * from a source tree has one, the lockfile or manifest that lists it.
 */
export function manifestOf(locations: readonly string[]): string {
  const first = [...locations].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))[0];
  return first === undefined ? "" : first.replace(/^\/+/, "");
}

/** The package key of a finding no SBOM component could be matched to: the matcher's own name for it. */
export const fallbackPackage = (ecosystem: string, name: string): string => `osv:${baseEcosystem(ecosystem)}/${name}`;
