// E5a's fact tables: SBOMs stored once per content, OSV advisory versions, and match runs with their results.
//
// The SQL below is applied by the migration in ../db/migrations.ts. Once that migration has shipped, never change
// this SQL: change the schema with a new migration, as for every appsec migration.

import { appendOnlySql, currentViewSql, type FactTable } from "../db/facts.js";
import { ISO_TIME_GLOB } from "../db/time.js";

/** One row per SBOM content, keyed by the hash of its normalised component list. */
export const SBOMS: FactTable = { table: "sboms", key: ["sha256"] };
/** The normalised component list of each SBOM, written with it. */
export const SBOM_COMPONENTS: FactTable = { table: "sbom_components", key: ["sbom_sha256", "position"] };
/** Every version of an OSV advisory gitlib has seen. The newest row per advisory is what gitlib knew. */
export const ADVISORY_VERSIONS: FactTable = { table: "advisory_versions", key: ["advisory_id"] };
/** One row per successful match run of an SBOM. The newest row per SBOM is what gitlib knew about it. */
export const SBOM_MATCHES: FactTable = { table: "sbom_matches", key: ["sbom_sha256"] };

const sha256Check = (column: string) => `length(${column}) = 64 AND ${column} NOT GLOB '*[^0-9a-f]*'`;
const timeCheck = (column: string) => `${column} GLOB '${ISO_TIME_GLOB}'`;

export const DEPENDENCIES_SCHEMA_SQL = `
  -- An SBOM, stored once per content (docs/appsec-identities.md, "SBOM"). sha256 is the hash of the normalised
  -- component list, so two runs of Syft over the same dependencies (which differ in serialNumber and timestamp) are
  -- one row. The commits it was made from are linked by scan observations (E5b), not here.
  CREATE TABLE sboms (
    id INTEGER PRIMARY KEY,
    recording_id INTEGER NOT NULL REFERENCES recordings (id),
    sha256 TEXT NOT NULL UNIQUE CHECK (${sha256Check("sha256")}),
    -- the version of gitlib's normalisation that produced sha256 (sbom.ts, SBOM_NORMALISATION)
    normalisation INTEGER NOT NULL CHECK (normalisation > 0),
    format TEXT NOT NULL CHECK (format = 'cyclonedx-json'),
    spec_version TEXT,
    -- the tool that made the first document stored with this content, e.g. syft 1.57.2
    generator TEXT NOT NULL CHECK (generator <> ''),
    generator_version TEXT NOT NULL,
    -- package components; unmatchable ones (no purl) are counted again in unmatchable_count
    component_count INTEGER NOT NULL CHECK (component_count >= 0),
    unmatchable_count INTEGER NOT NULL CHECK (unmatchable_count >= 0 AND unmatchable_count <= component_count),
    -- operating-system and file components, which are not packages and are left out of the component list
    skipped_count INTEGER NOT NULL CHECK (skipped_count >= 0),
    -- the first document stored with this content, kept for export, with credentials taken out of its URLs
    document TEXT NOT NULL CHECK (json_valid(document))
  ) STRICT;
  ${appendOnlySql("sboms")}
  ${currentViewSql(SBOMS)}

  -- The normalised component list of an SBOM, in the order hashed. A component with no purl (vendored source, a
  -- copied binary) is unmatchable: purl, package and package_version are NULL, and it is counted in coverage.
  CREATE TABLE sbom_components (
    id INTEGER PRIMARY KEY,
    recording_id INTEGER NOT NULL REFERENCES recordings (id),
    sbom_sha256 TEXT NOT NULL REFERENCES sboms (sha256),
    position INTEGER NOT NULL CHECK (position >= 0),
    -- CycloneDX component type: library, application, framework, ...
    component_type TEXT NOT NULL,
    -- normalised, with every qualifier
    purl TEXT,
    -- the purl without version or qualifiers: "which repositories use X?"
    package TEXT,
    -- the purl with its version and the qualifiers that change which advisories apply (purl.ts, KEY_QUALIFIERS)
    package_version TEXT,
    -- OSV's base ecosystem, when the purl type has one
    ecosystem TEXT,
    -- the purl Syft gave when it could not be read; the component is then unmatchable
    raw_purl TEXT,
    name TEXT NOT NULL,
    version TEXT,
    -- JSON arrays, sorted: [{ "alg", "content" }], paths where Syft found it, licence ids or expressions
    hashes TEXT NOT NULL CHECK (json_valid(hashes)),
    locations TEXT NOT NULL CHECK (json_valid(locations)),
    licenses TEXT NOT NULL CHECK (json_valid(licenses)),
    UNIQUE (sbom_sha256, position),
    CHECK ((purl IS NULL) = (package IS NULL) AND (purl IS NULL) = (package_version IS NULL))
  ) STRICT;
  CREATE INDEX sbom_components_package ON sbom_components (package);
  CREATE INDEX sbom_components_package_version ON sbom_components (package_version);
  ${appendOnlySql("sbom_components")}
  ${currentViewSql(SBOM_COMPONENTS)}

  -- One version of an OSV advisory, as a match run's output carried it. OSV publishes only an advisory's current
  -- version, so gitlib's history of one starts the first time it saw it. An identical record seen again adds no row
  -- (UNIQUE below), and a version older than the newest one held (from an older database snapshot) is not stored,
  -- so the newest row per advisory is always the newest version gitlib knew.
  CREATE TABLE advisory_versions (
    id INTEGER PRIMARY KEY,
    recording_id INTEGER NOT NULL REFERENCES recordings (id),
    advisory_id TEXT NOT NULL CHECK (advisory_id <> ''),
    -- SHA-256 of the record as canonical JSON
    record_sha256 TEXT NOT NULL CHECK (${sha256Check("record_sha256")}),
    -- source times from the record, in appsec's stored form; the record keeps them as OSV wrote them
    modified TEXT NOT NULL CHECK (${timeCheck("modified")}),
    published TEXT CHECK (published IS NULL OR ${timeCheck("published")}),
    withdrawn TEXT CHECK (withdrawn IS NULL OR ${timeCheck("withdrawn")}),
    -- JSON arrays of advisory ids, sorted. aliases join vulnerability groups; related never does.
    aliases TEXT NOT NULL CHECK (json_valid(aliases)),
    related TEXT NOT NULL CHECK (json_valid(related)),
    summary TEXT,
    -- OSV's severity array as given ([{ "type", "score" }]), and database_specific.severity (GitHub's label)
    severity TEXT NOT NULL CHECK (json_valid(severity)),
    severity_label TEXT,
    -- the whole OSV record
    record TEXT NOT NULL CHECK (json_valid(record)),
    UNIQUE (advisory_id, record_sha256)
  ) STRICT;
  ${appendOnlySql("advisory_versions")}
  ${currentViewSql(ADVISORY_VERSIONS)}

  -- One successful match run of one SBOM: the matcher, its database version and what it could not check. A run
  -- that failed has only its recordings (outcome failed). What gitlib knew about an SBOM at T is its newest row
  -- recorded at or before T, with that row's results.
  CREATE TABLE sbom_matches (
    id INTEGER PRIMARY KEY,
    recording_id INTEGER NOT NULL REFERENCES recordings (id),
    sbom_sha256 TEXT NOT NULL REFERENCES sboms (sha256),
    matcher TEXT NOT NULL CHECK (matcher <> ''),
    matcher_version TEXT NOT NULL,
    -- the database version: SHA-256 over the run's OSV snapshots (ecosystem, snapshot SHA-256, download time), and
    -- the snapshots themselves as JSON ([{ ecosystem, sha256, sizeBytes, downloadedAt, sourceUrl, feedNewest }])
    databases_sha256 TEXT NOT NULL CHECK (${sha256Check("databases_sha256")}),
    databases TEXT NOT NULL CHECK (json_valid(databases)),
    -- vulnerabilities | clean | no-packages, as the runner reported it. "clean" covers only what was checked:
    -- unchecked lists the ecosystems that had no database ([{ ecosystem, reason }]).
    outcome TEXT NOT NULL CHECK (outcome IN ('vulnerabilities', 'clean', 'no-packages')),
    unchecked TEXT NOT NULL CHECK (json_valid(unchecked)),
    job_id TEXT NOT NULL,
    -- the runner's clock: source times
    started_at TEXT NOT NULL,
    finished_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX sbom_matches_sbom ON sbom_matches (sbom_sha256);
  ${appendOnlySql("sbom_matches")}
  ${currentViewSql(SBOM_MATCHES)}

  -- What a match run found: a package of the SBOM affected by an advisory. Tied to the run (match_id), the SBOM and
  -- the advisory's own id; a result is current while its run is the SBOM's newest, so a later run that no longer
  -- reports it ends it without changing this row.
  CREATE TABLE match_results (
    id INTEGER PRIMARY KEY,
    recording_id INTEGER NOT NULL REFERENCES recordings (id),
    match_id INTEGER NOT NULL REFERENCES sbom_matches (id),
    sbom_sha256 TEXT NOT NULL REFERENCES sboms (sha256),
    advisory_id TEXT NOT NULL CHECK (advisory_id <> ''),
    -- the version of the advisory the matcher used (its modified time, stored form), when it could be read
    advisory_modified TEXT CHECK (advisory_modified IS NULL OR ${timeCheck("advisory_modified")}),
    -- the package as the matcher named it (OSV's ecosystem, name and version)
    ecosystem TEXT NOT NULL,
    package_name TEXT NOT NULL,
    package_version TEXT NOT NULL,
    -- the SBOM component it is, by normalised purl; NULL when no single component could be told apart
    purl TEXT,
    UNIQUE (match_id, advisory_id, ecosystem, package_name, package_version)
  ) STRICT;
  CREATE INDEX match_results_match ON match_results (match_id);
  CREATE INDEX match_results_advisory ON match_results (advisory_id);
  ${appendOnlySql("match_results")}

  -- The results of each SBOM's newest match run. Unlike the views currentViewSql makes, a result is not the newest
  -- row of a key: it is current while its run is current.
  CREATE VIEW match_results_current AS
  SELECT result.*, matches.recorded_at AS recorded_at
  FROM match_results result JOIN sbom_matches_current matches ON matches.id = result.match_id;
`;

/**
 * Migration 6: the repository's own packages. The scan runner marks a lockfile's root project, workspace members and
 * packages built from a directory of the tree (`PROJECT_PROPERTY`); SBOMs of normalisation 2 hash and store the mark,
 * and match runs leave those components out.
 */
export const PROJECT_COMPONENTS_SQL = `
  -- 1 for one of the scanned repository's own packages, which match runs leave out. 0 for every component stored
  -- before this column: those SBOMs (normalisation 1) were made without the mark.
  ALTER TABLE sbom_components ADD COLUMN project INTEGER NOT NULL DEFAULT 0 CHECK (project IN (0, 1));
  -- how many components are the repository's own; unmatchable_count does not count them
  ALTER TABLE sboms ADD COLUMN project_count INTEGER NOT NULL DEFAULT 0
    CHECK (project_count >= 0 AND project_count + unmatchable_count <= component_count);
`;
