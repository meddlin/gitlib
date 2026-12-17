// Base images (E10 step 2): which images each scanned commit's Dockerfiles name, what each image reference resolved
// to on its registry, and the SBOM of each image, stored once per image digest. Applied as appsec migration 9.
//
// The SQL below is applied by that migration (../db/migrations.ts). Once it has shipped, never change this SQL: change
// the schema with a new migration, as for every appsec migration.

import { appendOnlySql, currentViewSql, type FactTable } from "../db/facts.js";

/** The base images a commit's Dockerfiles name, from its newest infrastructure scan. */
export const DOCKERFILE_IMAGES: FactTable = { table: "dockerfile_images", key: ["copy", "commit_sha"] };
/** What an image reference resolved to for a platform. The newest row per image, reference and platform is current. */
export const IMAGE_RESOLUTIONS: FactTable = { table: "image_resolutions", key: ["image", "reference", "platform"] };
/** The SBOM of an image, by its platform manifest digest. */
export const IMAGE_SBOMS: FactTable = { table: "image_sboms", key: ["digest"] };

const commitCheck = (column: string) => `length(${column}) IN (40, 64) AND ${column} NOT GLOB '*[^0-9a-f]*'`;
const digestCheck = (column: string) => `${column} GLOB 'sha256:*' AND length(${column}) = 71 AND substr(${column}, 8) NOT GLOB '*[^0-9a-f]*'`;
const arrayCheck = (column: string) => `json_valid(${column}) AND json_type(${column}) = 'array'`;

export const IMAGES_SCHEMA_SQL = `
  -- The base images a scanned commit's Dockerfiles name (every FROM that is an image: not scratch, not an earlier
  -- stage), written with the commit's infrastructure scan: images is JSON [{ file, line, stage, alias, image, tag,
  -- digest, platform, final }], unresolved the FROMs that need a build argument with no default ([{ file, line,
  -- reason }]). One row per scan; the newest per copy and commit is current, and a commit's images are the same in
  -- every copy.
  CREATE TABLE dockerfile_images (
    id INTEGER PRIMARY KEY,
    recording_id INTEGER NOT NULL REFERENCES recordings (id),
    copy TEXT NOT NULL CHECK (copy GLOB '?*:?*'),
    commit_sha TEXT NOT NULL CHECK (${commitCheck("commit_sha")}),
    images TEXT NOT NULL CHECK (${arrayCheck("images")}),
    unresolved TEXT NOT NULL CHECK (${arrayCheck("unresolved")})
  ) STRICT;
  ${appendOnlySql("dockerfile_images")}
  ${currentViewSql(DOCKERFILE_IMAGES)}
  CREATE INDEX dockerfile_images_by_commit ON dockerfile_images (commit_sha);

  -- What gitlib found when it asked an image's registry about a reference (a tag, or a digest the Dockerfile pins) for
  -- one platform: the platform's manifest digest and the image's size (outcome ok, or too-large when it is over the
  -- limit and was not pulled), or why it could not (failed: not found, needs a login, …). A tag is asked again at most
  -- daily; the newest row is what gitlib believes the reference is now.
  CREATE TABLE image_resolutions (
    id INTEGER PRIMARY KEY,
    recording_id INTEGER NOT NULL REFERENCES recordings (id),
    image TEXT NOT NULL CHECK (image GLOB '?*/?*'),
    reference TEXT NOT NULL CHECK (reference <> ''),
    platform TEXT NOT NULL CHECK (platform GLOB '?*/?*'),
    outcome TEXT NOT NULL CHECK (outcome IN ('ok', 'too-large', 'failed')),
    digest TEXT CHECK (digest IS NULL OR (${digestCheck("digest")})),
    index_digest TEXT CHECK (index_digest IS NULL OR (${digestCheck("index_digest")})),
    size_bytes INTEGER CHECK (size_bytes IS NULL OR size_bytes >= 0),
    error TEXT,
    CHECK ((outcome = 'failed') = (digest IS NULL)),
    CHECK (outcome <> 'failed' OR error IS NOT NULL)
  ) STRICT;
  ${appendOnlySql("image_resolutions")}
  ${currentViewSql(IMAGE_RESOLUTIONS)}

  -- The SBOM of an image (Syft, pulled from its registry), by the platform's manifest digest: an image's content never
  -- changes under its digest, so it is made once. The SBOM itself is stored once per content in sboms, like a commit's.
  CREATE TABLE image_sboms (
    id INTEGER PRIMARY KEY,
    recording_id INTEGER NOT NULL REFERENCES recordings (id),
    digest TEXT NOT NULL CHECK (${digestCheck("digest")}),
    image TEXT NOT NULL CHECK (image GLOB '?*/?*'),
    platform TEXT NOT NULL CHECK (platform GLOB '?*/?*'),
    sbom_sha256 TEXT NOT NULL REFERENCES sboms (sha256),
    size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
    generator TEXT NOT NULL CHECK (generator <> ''),
    generator_version TEXT NOT NULL,
    job_id TEXT NOT NULL CHECK (job_id <> ''),
    -- the runner's clock: source times
    started_at TEXT NOT NULL,
    finished_at TEXT NOT NULL
  ) STRICT;
  ${appendOnlySql("image_sboms")}
  ${currentViewSql(IMAGE_SBOMS)}
  CREATE INDEX image_sboms_by_sbom ON image_sboms (sbom_sha256);
`;
