/**
 * @gitlib/appsec: gitlib's application security capability.
 *
 * It may import @gitlib/core; core never imports it (test/core-boundary.test.ts fails if it does). Nothing here runs
 * or shows unless the appsec switch is on: `AppConfig.appsec` in core, set by GITLIB_APPSEC_ENABLED, the Settings
 * page or `[appsec] enabled` in config.toml.
 *
 * Slice 2 ("first scan, end to end") is built: the watched list, scans of each watched repo's default-branch tip and
 * tags through the scan runner, SBOMs, match runs and the reads the Security pages show. Slice 3's first half is too:
 * dependency issues and triage.
 */
export const APPSEC_PACKAGE_NAME = "@gitlib/appsec";

// E2, data foundation: appsec.db, recordings, append-only fact tables and "as of" reads (docs/appsec-time-model.md).
export * from "./db/index.js";

// ---- scan runner (E4): the client web uses to run scanners in apps/scan-runner, and the contract they share ----
export * from "./scan-runner/index.js";

// E3, identities and the watched list: lineage, local and forge copies, refs and releases (docs/appsec-identities.md).
export * from "./identities/index.js";

// ---- dependencies and SBOM, content-keyed half (E5a): SBOMs once per content, advisory versions, match runs,
// vulnerability groups ----
export * from "./dependencies/index.js";

// ---- dependencies and SBOM, commit half (E5b): the scan pipeline, its schedule, SBOM observations, and what the
// Security pages read ----
export * from "./scanning/index.js";

// ---- dependency issues and triage (E5 step 5, E6): the occurrence-to-issue pipeline, OpenVEX statements, merges,
// splits, alias corrections, the Dependabot link, and what the Security pages read about issues ----
export * from "./issues/index.js";
