/**
 * @gitlib/appsec: gitlib's application security capability.
 *
 * It may import @gitlib/core; core never imports it (test/core-boundary.test.ts fails if it does). Nothing here runs
 * or shows unless the appsec switch is on: `AppConfig.appsec` in core, set by GITLIB_APPSEC_ENABLED, the Settings
 * page or `[appsec] enabled` in config.toml.
 *
 * So far there is only the switch and an empty Security page; scanning and the appsec database come in later slices.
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
