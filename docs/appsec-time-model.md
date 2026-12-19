# Appsec data: time model

Status: **decided** (2026-12-07): the two-time model and the four decisions under "Decisions". Nothing is built. This
note depends on the appsec decision in `docs/appsec-platform.md`, which is still proposed; if that changes, this
model still applies to wherever appsec's data ends up.

## Context

The SDLC graph has to answer a fixed set of questions, and every fact gitlib records from v1.0 onward should exist
because one of them needs it. The first three:

1. Which of my repos, at which commits, include a package affected by CVE-X, and since when?
2. Which findings on this repo are open, who suppressed which ones and why, and which are past their SLA?
3. For this release or tag, show the commit, the scans run against it, its SBOM, and any finding that was open when
   it shipped.

Planned next: coverage (what has no recent results), which commit introduced and fixed a finding, changes between
two releases, which scanner and database version produced a result, and time to fix.

Question 3 is really two questions: **what did we know when we shipped**, and **what do we know now about what we
shipped**. Answering both needs two separate times on every fact, kept for good. That has to be in place before any
data is collected, because the time a past fact was learned cannot be recovered later.

What gitlib does today:

- Timestamps are ISO-8601 UTC text (`toISOString()`), for example `started_at`, `observed_at`, `created_at`.
- Dependabot watch already keeps two times apart: `dependabot_findings.observed_at` is when GitHub was actually asked,
  which is older than the run for a finding carried over from an earlier run (`packages/core/src/dependabot/store.ts`).
- Existing tables are updated in place: planning rows have `updated_at`, and `dependabot_explanations` is upserted.
  That stays as it is. **This model applies to appsec's fact tables only.**
- Writers that can run at once (the CLI and the web server) take `BEGIN IMMEDIATE` transactions; Dependabot's lease
  does this.

## Terms

- **Valid time:** when a fact was true in the world.
- **Recorded time:** when gitlib learned it. Always gitlib's own clock, set when the row is written.
- **Source time:** a time the source states, such as an advisory's `published` date, a tagger date or a forge's
  release time. Stored as ordinary data; never used as recorded time.
- **Recording:** one act of writing facts (a scan, an advisory sync, something you entered, a scheduled job). It holds
  the recorded time and the source.
- **As of T:** what gitlib believed at recorded time T.

## Valid time for code is a commit

Facts about code are true at a commit, not at a time. Commit timestamps are unreliable: author and committer dates
differ, rebases rewrite them, and anyone can set them. So:

- Facts derived from code (SBOM contents, scanner findings) are **valid at a commit SHA**.
- Facts about the world and about your decisions (advisories, suppressions, SLA policies, refs, releases) are
  **valid over a wall-clock interval**.
- Recorded time is a wall-clock time for every fact.

A commit's date is used only for display, for example to show "since when" as a date.

## Fact types

| Fact | Valid time | Recorded time | Notes |
|---|---|---|---|
| SBOM at a commit | the commit | the scan's recording | A rescan with a newer scanner is a new observation; both are kept |
| Scanner finding at a commit | the commit | the scan's recording | Same |
| Advisory version | its own `published` → `withdrawn`, as source times | each sync that saw a new `modified` | Every version gitlib fetched is kept |
| Match result (a package version in an SBOM matched to an advisory) | the SBOM, so every commit that has it | the match run's recording | Recorded with the matcher and its database version (see "Matching") |
| Triage or suppression | `valid_from` → `valid_to` (expiry) | when entered | OpenVEX status and justification |
| SLA policy | in force from → to | when entered | A finding is judged by the policy in force when it opened |
| Ref (tag or branch) → commit | approximate: from first to last observation | each observation | A move is only known to fall between two observations |
| Release | its ship time (see decision 2) | when gitlib saw it | |
| Scan run, including failures and skips | none | itself | Coverage: "not scanned" must differ from "scanned, nothing found" |

## Storage

### Recordings

Every write belongs to one recording, which holds who or what wrote it and when.

```sql
-- Sketch, not the final schema.
CREATE TABLE recordings (
  id          INTEGER PRIMARY KEY,
  recorded_at TEXT NOT NULL,  -- gitlib's clock, ISO-8601 UTC, never decreasing
  kind        TEXT NOT NULL,  -- scan | advisory_sync | user | job | purge
  actor       TEXT NOT NULL,  -- the user, or the job's name
  source      TEXT NOT NULL,  -- e.g. scanner name, scanner version and database version; the advisory feed
  outcome     TEXT NOT NULL,  -- ok | partial | failed | skipped
  detail      TEXT            -- JSON
) STRICT;
```

`recorded_at` never goes backwards. Inside a `BEGIN IMMEDIATE` transaction, the writer takes the larger of the current
time and the newest `recorded_at` plus 1 ms. This keeps order correct if the machine's clock steps back, and the
transaction keeps the CLI and the web server from reading the same "newest" value.

### Fact tables are append-only

Fact rows are only inserted. A change of mind, a correction or a retraction is a new row. Triggers enforce this:

```sql
-- Sketch: one fact table.
CREATE TABLE suppressions (
  id            INTEGER PRIMARY KEY,
  recording_id  INTEGER NOT NULL REFERENCES recordings(id),
  finding_key   TEXT NOT NULL,
  status        TEXT NOT NULL,  -- OpenVEX: not_affected | affected | fixed | under_investigation
  justification TEXT,           -- an OpenVEX justification value, required for not_affected
  reason        TEXT,           -- your own words
  valid_from    TEXT NOT NULL,  -- defaults to the recording's recorded_at
  valid_to      TEXT,           -- NULL: no expiry
  retracted     INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TRIGGER suppressions_no_update BEFORE UPDATE ON suppressions
BEGIN SELECT RAISE(ABORT, 'suppressions are append-only'); END;

CREATE TRIGGER suppressions_no_delete BEFORE DELETE ON suppressions
WHEN NOT EXISTS (SELECT 1 FROM purge_in_progress)
BEGIN SELECT RAISE(ABORT, 'suppressions are append-only'); END;
```

### Reading "as of"

What gitlib believed at T is the newest row per key whose recording is at or before T, unless that row is a
retraction:

```sql
-- Suppressions as gitlib believed them at :as_of, then those in force at :valid_at.
WITH known AS (
  SELECT s.*, r.recorded_at,
         ROW_NUMBER() OVER (PARTITION BY s.finding_key ORDER BY r.recorded_at DESC, s.id DESC) AS newest
  FROM suppressions s JOIN recordings r ON r.id = s.recording_id
  WHERE r.recorded_at <= :as_of
)
SELECT * FROM known
WHERE newest = 1 AND retracted = 0
  AND valid_from <= :valid_at AND (valid_to IS NULL OR valid_to > :valid_at);
```

SQLite views cannot take parameters, so each fact table gets a `*_current` view (as of now, in force now). Queries
with other times are built in `@gitlib/appsec`. If these reads become slow, add precomputed "current" tables that are
rebuilt from the facts. They count as derived data, not facts.

### SBOMs are stored once per content

Many commits have the same dependency set. The normalised component list (packages as purls) is stored once under
its content hash, with the original document kept for export. Each scan adds a small observation row: commit,
SBOM hash, generator and recording.

### Matching

Amended 2026-12-14. Vulnerabilities are matched by a matcher run over stored SBOMs, after each new SBOM and on a
schedule, not by code in gitlib. Each run is a recording whose source names the matcher and its database version, and
its results are facts. "As of T" therefore means the newest match run for an SBOM recorded at or before T. Writing a
matcher in gitlib was rejected because version ranges differ by ecosystem (semver, PEP 440, Maven, git commits).
Advisory versions seen in the matcher's output (ID, aliases, published, modified, withdrawn) are stored as advisory
facts. The matcher is chosen in the first scan-runner step of `docs/appsec-v1-plan.md`.

### Derived data

Precomputed "current" tables, vulnerability groups and other caches are not facts. They can be deleted and rebuilt
at any time, so they are not append-only.

### Purge

There is exactly one way to delete facts, for cases such as a secret value stored by mistake or a repository you want
forgotten. In one transaction, the purge inserts a row into `purge_in_progress` (which lets the delete triggers
through), deletes the rows, writes a `purge` recording that says what was removed and why (not the content), and
removes the `purge_in_progress` row.

## Decisions

Made by the owner on 2026-12-07.

### 1. "What we knew" shows two views, labelled

- **gitlib knew** (the default): advisory versions whose recording is at or before the time asked about.
- **Publicly known**: advisories whose own `published` date is at or before that time. This view is
  **reconstructed** from the newest version of each advisory that gitlib holds. If an advisory's affected versions
  were changed after that time, the public view can differ from what was really public then, so it is labelled as
  reconstructed.

Reports on a release show both, and what gitlib knows now.

### 2. Ship time: the forge's release time, otherwise the tag's date or when gitlib first saw the tag

Until gitlib records deployments, a release is shipped at:

1. a time you set by hand, if there is one;
2. otherwise the GitHub or GitLab release's own time;
3. otherwise, for a tag that was already there when gitlib first synced its repository, the date on the tag: the
   annotated tag's tagger date, else the tagged commit's committer date. Marked **approximate**: whoever made the tag
   set it, and the release may have shipped later;
4. otherwise the first time gitlib saw the tag, marked **approximate**. Local-only repositories use this for every tag
   made after watching began.

Each release row stores the ship time, where it came from (`manual`, `forge`, `tag_date`, `tag_seen`) and whether it
is approximate. Precedence is by source in that order, not by which row is newest: forge data that arrives after a
`tag_seen` row still wins. A hand-set time is a new row like any other change.

Step 3 was added after v1.0 (owner's decision, 2026-12-19; appsec migration 10). Before it, every tag that predated
watching got the watch time, so a release report on an old tag read as if gitlib had been watching when it shipped.
A tag date is earlier than anything gitlib recorded, so "gitlib knew at ship time" reads "not scanned by ship time",
which is what happened. Repositories watched before migration 10 get `tag_date` rows on their next sync, recorded
then; the rules are in [appsec-identities.md](appsec-identities.md).

### 3. Append-only fact tables with "as of" views

As described under "Storage". Rejected: keeping a recorded-from/recorded-to range on each row. Reads would be faster,
but every new row would have to edit an older one, so a bug could change history.

### 4. Your decisions can be backdated, and backdating is flagged

`valid_from` defaults to the recording's `recorded_at`, and you can set it earlier. Nothing is stored to mark a
backdated row. Reports work it out by comparing `valid_from` with `recorded_at` and label the row. Backdating never
changes what gitlib knew before you entered it: a suppression entered on Dec 5 and valid from Dec 1 is absent from
"what we knew" as of Dec 3.

## How questions 1–3 read the model

**Question 3**, for release R at commit C, shipped at S:

- *gitlib knew at S*: scans and SBOMs of C, advisory versions, suppressions and SLA policies, all as of S, with
  suppressions and policies in force at S.
- *publicly known at S*: the same, with advisories chosen by their `published` date (decision 1).
- *known now*: the same, as of now.
- *learned since shipping*: the difference between "known now" and "gitlib knew at S".
- If no scan of C was recorded by S, the "gitlib knew" view says **not scanned by ship time** rather than showing no
  findings.

**Question 1**: the newest match run for each SBOM, as of now. "Since when" is the earliest commit on the
branch's history whose lockfile has the affected version. It is defined by that commit and displayed with its date.

**Question 2**: findings at the newest scanned commit on the default branch, minus suppressions in force now. Who
suppressed a finding and why come from the suppression rows and their recordings. A finding is past its SLA if it has
been open longer than the policy in force when it opened allows. (SLAs are not in v1.0; v1.0 shows each issue's age.)

## Open questions

1. **Identities:** decided in `docs/appsec-identities.md` (2026-12-10). `finding_key` above is the issue key defined
   there.
2. **Advisory history:** answered 2026-12-14. OSV publishes only the current version of each record (its API and bulk
   exports take no version), so gitlib's history of an advisory starts at its first sync, and gitlib keeps its own
   snapshots. OSV does publish a change feed, `modified_id.csv`.
3. **Retention.** Fact tables grow for good. Decide later whether old scan observations are summarised, and how that
   is recorded.
4. **Scans in progress:** answered 2026-12-14 by `docs/appsec-v1-plan.md`, and built as described under "As built".
   A job writes a start row when it begins and an outcome row when it ends.

## As built (E2)

The storage above is built in `packages/appsec/src/db` (`@gitlib/appsec`). Where it differs from the sketches:

- **A job's outcome is its own `recordings` row.** `AppsecDatabase.start` writes a start row (`outcome` NULL) and
  `finish` appends an outcome row whose `start_id` names it, with the job's facts in the same transaction. Facts
  reference the row written with them, so a scan's results are recorded when it finished, not when it started. A
  start row with no outcome row is a job that has not finished. Something done in one write (your decision, a
  skipped attempt) is one row with its outcome. The `recording_runs` view gives one row per job.
- **The database enforces the clock.** A trigger refuses a `recorded_at` that is not later than every earlier one,
  and a `CHECK` refuses any time not in `toISOString()` form, which would sort wrongly as text.
- **`INSERT OR REPLACE` gets past the sketch's triggers.** SQLite deletes the replaced row without firing delete
  triggers unless `recursive_triggers` is on, so every appsec connection turns it on.
- **A purge cannot skip its recording.** `purge_in_progress` holds the purge's start row. Triggers refuse to open
  the gate without that row and to close it before the outcome row (what went from which table, and why) is
  written.
- **Fact tables are checked.** Every table but `purge_in_progress` and derived tables (named `derived_…`) must get
  `appendOnlySql(table)` and have `id` and `recording_id`, or the migration that adds it rolls back.
  `currentViewSql` makes the `*_current` view, and `readAsOf` / `asOfSql` read as of any recorded and valid time.
- **Backups include `appsec.db`** whenever it exists, whether appsec is on or off. Core names the file
  (`APPSEC_DATABASE_FILE`) and never imports appsec. A restore of a backup without it leaves the current file.

## As built (E5a: SBOMs, advisory versions, match runs)

The content-keyed half of E5 is built in `packages/appsec/src/dependencies`, as one migration. The commit side
(scan observations, the scheduler, "Scan now", dependency issues, "since when") is E5b. Where it differs from the
sections above or adds to them:

- **What an SBOM's hash covers.** `sboms.sha256` is the SHA-256 of the normalised component list: for each package
  component, its CycloneDX type, normalised purl, name, version, hashes, locations (Syft's `syft:location:N:path`)
  and licences, sorted. Serial number, metadata (timestamp, tool, the scanned repo and commit), `bom-ref`s and the
  dependency graph are left out. This is more than `docs/appsec-identities.md` lists (purls plus the file hashes of
  unmatchable components): locations are in because a dependency issue is one per manifest, so the same packages in
  different manifests must be different SBOMs; licences are in because E5 reads them from the SBOM. `normalisation`
  records the version of these rules. Normalisation 2 also hashes whether a component is the repository's own (see
  "As built (the repository's own packages)").
- **Operating-system and file components are skipped** and counted (`skipped_count`). A package component with no
  purl, or one that cannot be read, is stored as unmatchable and counted (`unmatchable_count`), unless it is the
  repository's own.
- **The first document seen with a content is kept**, with the user name and password taken out of every URL in it
  (plain or percent-encoded in a purl qualifier), because Syft copies registry and download URLs, which can carry
  tokens.
- **Purls** are normalised by `packageurl-js`, pinned to an exact version, since a change in its output would change
  hashes. Each component also gets `package` (no version or qualifiers) and `package_version` (version plus the
  `distro` qualifier, the one qualifier that changes which advisories apply).
- **Advisory versions** are the OSV records a match run's output carries, written in that run's recording. A record
  identical to one held adds no row. A record older (`modified`) than the newest held is not stored: it comes from an
  older snapshot of another ecosystem's database, and storing it would make the newest row an older version.
  Severity is worked out when read, not stored: a CVSS v3 vector's base score, else GitHub's label, else Ubuntu's
  priority, else a CVSS v2 score. CVSS v4 vectors are not scored.
- **A match run is one recording per SBOM.** Its outcome row's source is
  `osv-scanner <version>; OSV databases sha256:<digest>`, the digest being SHA-256 over each snapshot's ecosystem,
  SHA-256 and download time. The full snapshot list is in `sbom_matches.databases` and the outcome row's detail.
  The outcome is `ok`, or `partial` when an ecosystem had no database (`sbom_matches.unchecked`). A failed run has
  only its recordings, so the SBOM's last good run stays current.
- **Results are current while their run is.** `match_results` rows hang off their run, and `match_results_current`
  is the results of each SBOM's newest run, so a later run that no longer reports an advisory ends that result
  without touching the old row. This differs from the views `currentViewSql` makes (newest row per key). A result
  names the package as OSV-Scanner does and carries the SBOM's purl when exactly one component matches.
- **Vulnerability groups are derived on read** from the advisory versions held as of a time: aliases joined
  transitively, never `related`. `groupAdvisories` takes alias corrections as a parameter until E6 records them.
- **No scheduler.** `rematchStoredSboms` re-matches every stored SBOM (or the ones given), one recorded run each.


## As built (E5b: scans, SBOM observations, the schedule)

The commit half of E5 (steps 1–3) is built in `packages/appsec/src/scanning`, as appsec migration 4. Where it differs
from the sections above or adds to them:

- **A scan pass is a job recording** (`kind` `job`, source `gitlib scan (default-branch tips and tags)`). Its outcome
  row says what happened to each watched copy: scanned, up to date, skipped, busy, failed, or not attempted because
  the pass stopped (the runner could not be reached). The actor is `job:scan` for the schedule and `user:web` or
  `user:cli` for Scan now, with the trigger in the detail.
- **Each commit scanned is its own `scan` job recording** (start row when the runner's sbom job is handed over), with
  the copy, path, commit and refs in its detail. It ends `ok`, written with the SBOM (`writeSbom`, once per content) and
  an `sbom_observations` row in the same transaction, or `failed` with the error and whether the scanner failed on
  the commit (`failure: job`) or the runner could not be reached (`failure: runner`). So a scan that crashed shows as
  unfinished, and a failed one is distinguishable from one never tried.
- **A skipped copy is a one-shot `scan` recording** with outcome `skipped` and the reason (no lineage, not found,
  outside the folder the runner reads). It is written again only when the reason changes; the passes' recordings say
  when gitlib looked.
- **`sbom_observations`** links a copy and commit to an SBOM hash, with the generator, the runner's job id and its
  clock. Key: copy and commit; a rescan with a newer scanner adds a row. "Has this commit an SBOM?" is asked across
  copies: a commit's tree is the same in every clone, so one scanned through one clone is not scanned again through
  another.
- **Leases are not facts.** `lease_scans` holds who is scanning which copy now (and `rematch`): a claim that lapses
  15 minutes after its holder last renewed it. The migrations runner exempts `lease_…` tables from the append-only
  rule, as it does `derived_…` tables; nothing reads them as history.
- **Matching:** a new SBOM is matched at once. The daily re-match takes the SBOMs observed at a watched copy's current
  default-branch tip or tags (not every SBOM stored), each about once a day.
- **Indexes on recordings** by `json_extract(detail, '$.copy')` for scans and `'$.sbom'` for match runs, so coverage
  reads one copy's attempts without scanning every recording.
- **Clean** is `outcome === "clean"` with every ecosystem checked (`isClean`); the pages and the CLI say "none found in
  the ecosystems checked" otherwise, and list the unchecked ecosystems.

## As built (issues and triage: E5 step 5, E6)

Dependency issues, occurrence links and triage are built in `packages/appsec/src/issues`, as appsec migration 5. Where
they differ from the sections above or add to them:

- **Five fact tables:** `issues` (one row per issue, when it is first sorted into or a split makes it), `issue_links`
  (which issue each occurrence belongs to; key: the occurrence), `issue_merges` (key: the merged issue; `retracted`
  undoes a merge), `issue_statements` (OpenVEX statements; key: issue and scope; valid from/to; `retracted` withdraws
  one) and `advisory_alias_corrections` (key: the advisory pair; `retracted` withdraws one). Each has a `*_current`
  view, which for statements is in force now.
- **A dependency occurrence is content-keyed, not one per commit.** It is one package of an SBOM (by position) affected
  by one advisory, within one lineage, so every commit of that lineage whose SBOM it is has it, and a daily re-match
  that reports it again adds nothing. Which commits have it is read through `sbom_observations` and the refs. This
  keeps links from growing with every commit and every re-match, as SBOMs are stored once per content. Secrets and
  code findings (later slices) will be occurrences at a commit: `issue_links` has a `commit_sha` column for them.
- **The sorting pipeline is shared by every kind.** `sortOccurrences` takes a kind's occurrences (each with its key and
  the issue it starts) and its rules (which recorded issue takes an occurrence instead), and writes, in the caller's
  recording, a link for each occurrence with none (or one from older rules: `issue_links.rules` holds the version) and
  an issue row for each new issue. Links a person made by splitting (`method = 'split'`) are never re-sorted.
  `syncIssues` is the dependency half: one `job` recording by `job:issues`, source `gitlib issues (sorting rules v1)`,
  and nothing at all when every current occurrence is sorted. Scan and re-match passes run it at their end, the scan
  schedule when it starts, and pages start it in the background when they see unsorted occurrences.
- **Merges are issue-level facts,** not re-links: an issue merged into another is triaged as it (its statements cover
  both), and occurrences sorted into it later show there too. Unmerging restores it with its own statements.
- **Splits are re-links:** the occurrences of one advisory in a dependency issue get links (method `split`) to the
  issue keyed by that advisory, which the rules then send that advisory's later occurrences to.
- **Statements follow the sketch,** with `scope` (`lineage`, or a copy key that takes precedence for that copy) and
  OpenVEX's rules as `CHECK`s: `not_affected` needs a justification or a reason, `affected` a reason, and only
  `not_affected` takes a justification. `valid_from` defaults to the recording's time; a backdated row is worked out on
  read (`valid_from < recorded_at`). A withdrawal is a row with `retracted = 1` (its status repeated, its reason the
  reason for withdrawing). "In force now" uses the later of gitlib's clock and the newest recorded time, so a statement
  entered this millisecond is in force at once even when recorded times run ahead of the clock.
- **Alias corrections apply wherever groups are worked out,** as of the same time: `groupsWithCorrections` (the
  Security pages' vulnerable packages, issue severities and display ids, and the sorting rules).
- **`AsOfQuery.keys` takes lists:** `{ occurrence: [...] }` narrows ranking to any of those keys (`IN (SELECT value FROM
  json_each(?))`), for reading the links of a set of occurrences.
- **Dependabot is read, not recorded:** the "fix in progress" link reads Dependabot watch's newest check in `gitlib.db`
  when a page is built; nothing about it is written to `appsec.db`.

## As built (the repository's own packages)

Syft lists a lockfile's own project as an ordinary `library` component: a `package-lock.json` with `"name": "api"`
gives `pkg:npm/api@1.0.0`. OSV-Scanner looks these up like any other package, so an advisory for an unrelated public
package with the same name and version would become a finding and an issue against the repository's own code. OSV's
npm data alone holds tens of thousands of malicious-package (`MAL-`) advisories, each covering every version of a name,
and dependency-confusion squats copy internal names on purpose. Appsec migration 6 and SBOM normalisation 2 deal with
them. Where this differs from the sections above or adds to them:

- **What Syft 1.57.2 lists** (directory scans, checked 2026-12-16 with the pinned image): `package-lock.json` v2 and
  v3 list the root, workspace members, `file:` directories and the links to them (`version` `UNKNOWN`, a purl
  without a version); Yarn Berry lists the root and workspaces (`0.0.0-use.local`); `uv.lock` the root and editable
  members; `pom.xml` the pom's own project; `.deps.json` its `project` libraries; `Cargo.lock` path crates (without a
  purl); `Gemfile.lock` its PATH gems; a `.gemspec` its gem, but installed gems' specs too; `composer.lock` and
  `poetry.lock` their path packages. `go.mod`, `package-lock.json` v1, Yarn classic, pnpm and Bun do not list the
  project. OSV-Scanner v2.7.1 looked up every one that has a purl.
- **The scan runner marks them,** because nothing in the CycloneDX output tells them apart: the npm root and its
  dependencies carry the same properties, and the dependency graph has gaps (a workspaces-only root has no edges,
  and many real dependencies have no incoming one). Syft writes its own JSON in the same run (`-o syft-json=<file>`),
  and `apps/scan-runner/src/projects.ts` reads what each cataloger recorded there (`pomProject`, `type: project`, an
  empty Cargo `source`, a uv or Poetry `index` that is a directory, a Yarn `workspace:` resolution, a Composer `path`
  dist). Where Syft dropped it, the lockfile is read from the copy: a `package-lock.json` entry outside every
  `node_modules/` (a bundled dependency has the same empty `resolved` and `integrity` as the root, but sits under
  `node_modules/`), and Gemfile.lock PATH sections. A `.gemspec` counts only when a Gemfile.lock builds it from its
  own directory. Each one gets the CycloneDX property `gitlib:package:project` (`PROJECT_PROPERTY`), whose value says
  why. When Syft's JSON cannot be read, nothing is marked and everything is matched, as before.
- **Kept, hashed, not matched.** `normaliseSbom` reads the mark into `SbomComponent.project`, stored in
  `sbom_components.project` and counted in `sboms.project_count`. The mark is hashed (normalisation 2), because it
  changes what is matched; the runner's wording of why is not. A project component is not counted as unmatchable,
  even without a purl. `matchSbom` sends OSV-Scanner `documentForMatching(document)`: the stored document without
  them or the dependency graph's references to them, and records how many it left out (`projectsLeftOut`). The stored
  document keeps them for export, and occurrences are never tied to them. The pages and `gitlib appsec scan` count
  them apart from packages.
- **Older SBOMs are unchanged.** SBOMs of normalisation 1 have no marks (`project` and `project_count` are 0), keep
  their hash, and are matched as before. A commit that already has an SBOM is not scanned again, so only commits
  scanned from now on get marked SBOMs.
- **Limits.** A third-party package vendored into a directory and installed from it (`file:`, a uv `directory`
  source, a Bundler `path:`) is treated as the repository's own, and is not matched. A gem repository without a
  committed Gemfile.lock keeps its gemspec matched. An advisory against the repository's own published package (the
  repository is that package's source) is not a dependency issue and is not reported here.

## As built (slice 3b: "since when", the CVE search, the release report)

Questions 1 and 3 are built in `packages/appsec/src/reports` as reads only: no migration, no new fact table, nothing
written. Where they fill in what "How questions 1–3 read the model" left open:

- **"Since when" is derived, not recorded.** It is a function of git objects that never change: the first-parent line
  behind a commit and the manifest blobs on it. So it is worked out on read from the clone's object store
  (`git rev-list --first-parent`, `git cat-file --batch-check` for the manifest's blob at each commit, `git cat-file
  blob` for each distinct version), never the working folder, and kept in memory per process, keyed by commit,
  manifest, package and version. It is not "as of" anything: the same answer whenever it is asked. Git runs with
  `GIT_NO_LAZY_FETCH=1` and `GIT_OPTIONAL_LOCKS=0`, so it never reaches a remote or takes a lock.
- **What it walks:** from the newest affected scanned commit of a copy (the default-branch tip when it is affected,
  else the newest affected tag, else the newest earlier scanned commit), back along first parents, reading the manifest
  the SBOM component was found in (its Syft location). It stops at the first commit, going back, whose manifest does not
  list the package at that exact version, or has no such manifest. "Since when" is the commit after that: the start of
  the unbroken run that reaches the scanned commit. An earlier run (added, removed, added again) is not reported. A
  version merged in from a branch arrived with the merge commit.
- **How far back:** at most 20,000 commits and 300 distinct versions of the manifest. Past either, or past a manifest
  version that can't be read, the answer is "at or before" the oldest commit checked (`bound: limit`); having it since
  the branch's first commit is `bound: root`.
- **"Has the version"** is read per kind of manifest, by name and exact version as the file lists them, never by
  searching for the version text: npm (`package-lock.json` v1–v3, `npm-shrinkwrap.json`, `yarn.lock` classic and
  Berry, `pnpm-lock.yaml` v5–v9, an installed `package.json`), Python (`requirements*.txt`, `Pipfile.lock`,
  `poetry.lock`, `uv.lock`, `pdm.lock`, names compared as PEP 503 normalises them), `Cargo.lock`, `go.mod`, `go.sum`,
  `Gemfile.lock` and `composer.lock`. Any other manifest (`pom.xml`, Gradle, NuGet, a binary) gets "since when unknown".
  The package is looked for as Syft named it in the SBOM, the way the manifest names it.
- **Only the exact affected version** is followed. An earlier, different version that the same advisory also affects
  ends the run: finding that would mean matching every historical manifest, which gitlib leaves to the matcher.
- **The CVE search** finds the id (any alias, any case) in `vulnerabilityGroupsAsOf(asOf)`, then, for each copy
  watched at that time, reads its followed refs and the commits scanned through it as of then, each commit's newest
  SBOM observation (from any copy) and that SBOM's newest match run as of then, and keeps the findings whose advisory is
  in the group. A followed commit with no SBOM, no match run, or a run that had no database for an ecosystem the group's
  advisories name (`affected[].package.ecosystem`) is a coverage gap, never "not affected". It takes `asOf`, so it
  answers "what did gitlib know about CVE-X at T".
- **The release report** reads the release from `listReleases` (ship time by source, `approximate` for `tag_date` and
  `tag_seen`) and the tag's commit as of the ship time; for a ship time before gitlib first saw the tag (a tag date, or
  an earlier time set by hand), the commit it first saw the tag name; a move since is reported. "gitlib knew" reads the
  observation, the match run and the groups as of the ship time; "publicly known" takes the newest match run now and
  keeps advisories whose newest version gitlib holds has `published` at or before the ship time and no `withdrawn`
  before it, grouped among themselves; "learned since" compares "known now" with "gitlib knew" per package by advisory
  ids, so a vulnerability whose group gained aliases since is not counted as new.

## As built (slice 4: secrets)

Secret scanning (E8) is built in `packages/appsec/src/secrets` and the scan runner's `secrets` job, as appsec migration
7. Where it fills in or adds to the sections above:

- **A secret scan is a job recording of its own kind, `secret_scan`,** not `scan`: SBOM coverage reads every `scan`
  recording of a copy as an attempt on a commit, and a history scan is not one. Start row when the runner's job is
  handed over (copy, lineage, how many commits included and excluded, whether it reads the whole history, the key's
  id); outcome `ok` written with its facts, `failed` with why and whether the scanner (`job`) or the runner (`runner`)
  failed, or one-shot `skipped` with the reason (no key, a runner built before secret scanning), written again only when
  the reason changes. A recordings index by copy covers them as `recordings_scans_by_copy` covers SBOM scans.
- **Three fact tables:** `secret_findings` (one row per occurrence, written once: a scan that covers a commit again adds
  nothing), `secret_scan_heads` (key: lineage and commit; "the history behind this commit was scanned in this
  lineage") and `secret_rotations` (key: issue; the newest row is the status in force).
- **What is scanned is worked out from the heads,** as "has this commit an SBOM?" is from observations: the commits the
  copy's refs point at that are not heads of its lineage are included, and the lineage's newest heads are excluded
  (`git log <included> ^<excluded>` in the runner). The first scan of a lineage has no heads, so it reads the whole
  history behind the tip and every tag. Gitleaks takes both lists as one argument, which Linux limits to 128 KiB, so a
  job names at most 2,000 commits; heads beyond that are left out of the bound (an older head is almost always behind a
  newer one) and included commits beyond half of it wait for the next pass. An excluded commit the clone no longer has
  (rewritten history) is dropped by the runner and reported; its history is scanned again, and occurrences already
  recorded add nothing.
- **A secret occurrence is at a commit,** keyed by lineage, commit, file, line, column, rule and keyed hash. Its link
  in `issue_links` has `commit_sha` set and no lineage: the issue belongs to none. The lineage and the copy it was read
  through are in `secret_findings`. Findings are sorted into issues in the same transaction that records them, so they
  are never "not sorted yet"; `syncIssues` also sorts any recorded secret finding without a current link (after a
  rules change).
- **Rotation status is a fact about the issue,** with `valid_from` like a statement: the recording's time unless you
  say it happened earlier, which reads flag as backdated (decision 4). A date later than the recording is refused. It
  has no scope and no expiry: a secret is rotated everywhere or nowhere. OpenVEX statements are refused on secret
  issues.
- **Facts about the key:** each finding and head records the id of the key its hash was made with (`key_id`, an HMAC of
  a fixed string, 16 hex characters, that says nothing about the key). That is how a missing or changed key is told
  apart from "no secrets": reads compare the key in the app home with the ids recorded.
- **Ship time and "as of":** `currentRotations(db, issues, { asOf })` reads the status gitlib knew at a time. The
  release report does not show secrets yet.

Checked against the runner's pinned Gitleaks 8.30.1 image (2026-12-17): `gitleaks git <scratch repository> --log-opts
"--full-history --diff-filter=tuxdb <included> ^<excluded>" --report-path -` reads history through a bare repository
that only borrows the clone's objects, as a non-root user, with every capability dropped and a read-only root
filesystem; its JSON carries `Secret` and `Match` but no `Line` or `Fragment` (both are `json:"-"` or empty in git
mode); `Fingerprint` is `commit:file:rule:line`; a bad revision is logged as `ERR [git] fatal: …` and the exit code is
still 0 with an empty report.
## As built (code findings: E9)

Code scanning is built in `packages/appsec/src/findings` (the module is shared with infrastructure findings, E10) and
`apps/scan-runner/src/code.ts`, as appsec migration 8. Where it adds to the sections above:

- **Findings are stored once per content, like SBOMs.** A code scan's findings are normalised (sorted, every stored
  field in a fixed form) and hashed: `finding_sets` (one row per content; key `sha256`, with the kind and the
  normalisation version) and `finding_set_items` (the findings in hashed order: scanner, rule, file, lines and columns,
  fingerprint, severity, the rule's title, and as JSON the rule's stable ids, CWE and OWASP ids and links). A tip that
  moves without changing what is found adds an observation and nothing else. Never code: the runner sends where a rule
  matched and a fingerprint of the matched lines, and drops Opengrep's matched text, its message (which can quote the
  code), its metavariable values and the text of its errors before anything reaches `web`.
- **Observations tie sets to commits:** `finding_observations` (key: copy, commit, kind) names the set, the scanners and
  rules as they reported themselves, Opengrep's errors counted by kind, and the base commit with the files renamed
  since it. The base is the copy's previous observation of the same kind (`newestFindingObservation`), then each
  commit scanned in the pass. "Has commit X a code scan?" is asked across copies, as for SBOMs.
- **A code scan is a `scan` recording** like an SBOM scan, with `scanner: "code"` in its detail and source
  `opengrep <version> (<rules> <version>)` once it ends; its observation, set (when new) and rules are written in the
  outcome's transaction. A failed one ends `failed` with `failure: "job" | "runner"` and the same retry rules as SBOM
  scans. A runner that refuses the job type (built before code scanning) stops code scans for the rest of the pass
  only.
- **Rules are facts:** `scan_rules` (key: scanner, rule) records a rule the first time a scan reports it, with its
  title, the rules version it came with and its stable ids (GitLab's mapping `primary_id`s). `rule_aliases` (key:
  scanner, rule, alias_of; `retracted` withdraws one) says a rule is an older rule under a new id. A scan writes one
  when a rule new to gitlib shares a stable id with a known rule first seen under rules of another version: a rename
  by an upgrade, not a sibling. A person writes one with `gitlib appsec rules alias` (a `user` recording, source
  `gitlib rules`). A pair ever recorded is never written again by a scan, so withdrawing one sticks.
- **Code occurrences are content-keyed too:** (lineage, set, position), so a link is written once per finding of a
  set, not per commit. `issue_links.commit_sha` holds the commit it was sorted at (the tip's, when it is there); its
  parts hold the set, position, scanner, rule, file, anchor and line.
- **The sorting rules** (`findings/sorting.ts`, version 1) take an occurrence's own issue when it is recorded;
  otherwise the oldest issue whose own parts, or any of whose linked occurrences' parts, have a rule of the same alias
  group, the same anchor (the fingerprint) and the same file or the file it was renamed from at its base. Occurrences
  are sorted in the order their commits' scans were recorded, so a chain of renames (or a rename then a rule rename)
  is followed through the links in between. `syncIssues` sorts dependency, secret, code and infrastructure occurrences
  in one `job:issues` recording.

## As built (infrastructure and base images: E10)

Infrastructure scanning uses the code-findings tables (kind `infrastructure`); base images add appsec migration 9
(`packages/appsec/src/images`). Where they add to the sections above:

- **An infrastructure scan is a `scan` recording** with `scanner: "infrastructure"`, source `trivy <version>, opengrep
  <version> (gitlib-compose-rules <version>)`. Its observation, set and rules are written as for code. Trivy's check
  ids are the rules; their `Namespace` (`builtin.dockerfile.DS002`) is the stable id that joins a renamed check
  through a rule alias. Trivy's checks have no version of their own: `scan_rules.rules_version` is Trivy's.
- **`dockerfile_images`** (key: copy, commit) is written in the same transaction: the base images the commit's
  Dockerfiles name, as JSON (file, line, stage, alias, normalised image, tag, digest, platform, final), and the FROMs
  that need a build argument with no default. A commit's images are read across copies, newest scan first.
- **`image_resolutions`** (key: image, reference, platform): what a lookup found, `ok` (the platform's manifest digest,
  the index digest, the size) or `too-large`, or `failed` with the registry's reason. Reads take the newest good row and
  report a newer failure beside it, so a registry that is down for a moment does not make an image's issues go away.
- **`image_sboms`** (key: the platform manifest digest): an image's SBOM, stored in `sboms` once per content like a
  commit's, with Syft's version and the runner's times. A digest's content never changes, so it is made once.
- **Each lookup is a `scan` recording with `scanner: "image"`**, not tied to a copy: start row, then `ok` (detail: the
  digest, outcome `sbom` | `known` | `too-large`, size, SBOM) or `failed` (`failure: "job"` with the reason, which is
  also written to `image_resolutions`, or `"runner"`). A pass's outcome row counts them (`images`).
- **Base images' vulnerabilities are dependency occurrences** of every followed commit whose Dockerfile names the
  image: content-keyed by `["image", file, image, sbom, position, advisory, …]` (so two Dockerfiles naming one image are
  two issues, and a commit's own occurrences keep their old keys), with the manifest `<file> FROM <image>`. The
  dependency sorting rules apply as they are. `sbomsAtCurrentRefs` includes image SBOMs, so the daily re-match takes
  them.

## As built (slice 6: the SBOM view, the SBOM difference and exports)

E7 step 5 is built in `packages/appsec/src/exports` as reads only: no migration, no new fact table, nothing written.

- **A commit is named** by a tag, the default branch (or `tip`), or a commit id (7 hex characters or more) among the
  copy's followed refs and the commits scanned through it. Its SBOM is the newest observation of it from any copy; its
  base images are what its newest infrastructure scan recorded, with their current resolution and SBOM.
- **The SBOM difference** is "as known now": each commit's newest SBOM, each SBOM's newest match run, each commit's
  newest code and infrastructure scans, and the issue each occurrence is linked to now (merges followed; an occurrence
  not sorted yet counts under the issue the sorting rules would start for it). Packages are compared per package (purl
  without version, or type and name) and manifest, the repository's own left out. A kind of issue is compared only
  when both commits were scanned for it. Secrets are not compared: they are found in history, not in a commit's tree.
- **Exports reflect what is recorded.** SBOMs: the stored CycloneDX document (only `metadata.component`, naming the
  commit or image asked for, and a `gitlib:sbom:sha256` property change), or SPDX 2.3 made from the normalised
  components with the SBOM's first-stored time as its creation time, so the same SBOM exports the same way every time.
  Findings: the issue reads the Security tab uses, now. OpenVEX: the statements in force now, or with `asOf` the ones
  in force at T as recorded by T (`statementsInForce(validAt: T, asOf: T)`, alias groups as of T).
- **No export holds a secret.** Every string of every export goes through one scrubber last: each string's candidate
  pieces (runs bounded by letters and digits, at least 6 characters, and the whole string) are hashed with the
  secret-hashing key exactly as the runner hashes a secret, and a string with a hit is replaced whole. Only hashes
  recorded with the key in the app home can be searched for. This covers what the stored SBOM documents can hold (slice
  4's known limit: a file or package named after a secret); the documents themselves are unchanged.
