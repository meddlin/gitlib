/**
 * @gitlib/appsec: gitlib's application security capability.
 *
 * It may import @gitlib/core; core never imports it (test/core-boundary.test.ts fails if it does). Nothing here runs
 * or shows unless the appsec switch is on: `AppConfig.appsec` in core, set by GITLIB_APPSEC_ENABLED, the Settings
 * page or `[appsec] enabled` in config.toml.
 *
 * Slice 2 ("first scan, end to end") is built: the watched list, scans of each watched repo's default-branch tip and
 * tags through the scan runner, SBOMs, match runs and the reads the Security pages show. Slice 3 is too: dependency
 * issues and triage, the CVE exposure search with "since when" (read from git history) and the release report. Slice 4
 * adds secrets: committed secrets found by Gitleaks, named by a keyed hash, never stored or shown. Slice 5 adds code
 * scanning (Opengrep), infrastructure scanning (Trivy, Compose rules) and base images' SBOMs.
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

// ---- code and infrastructure findings (E9, E10): finding sets once per content, observations per commit, the rules
// scanners report and rule aliases, the occurrence-to-issue rules for them, and what the Security pages read ----
export * from "./findings/index.js";

// ---- base images (E10 step 2): the images Dockerfiles name, their registry resolutions and SBOMs ----
export * from "./images/index.js";

// ---- the three questions, slice 3 (E5 step 6, E7 steps 3–4): "since when" from git history, the CVE exposure search
// and the release report ----
export * from "./reports/index.js";

// ---- secrets, slice 4 (E8): the secret-hashing key, Gitleaks scans of watched history through the runner, one issue
// per secret across every repository, and its rotation status ----
export * from "./secrets/index.js";

// ---- the SBOM view and exports, slice 6 (E7 step 5): a commit's SBOM and its base images', the difference between two
// commits, and exports (CycloneDX, SPDX, SARIF, JSON, CSV, OpenVEX), each checked for secrets before it leaves ----
export * from "./exports/index.js";
