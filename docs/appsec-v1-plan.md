# Appsec v1.0: implementation plan

Status: **done** (2026-12-18). Every epic below is built and merged, or in the last merge request (E11); the
owner's decisions still open, each with what was built as the default, are in [Open decisions](#open-decisions). It
was planned on 2026-12-14 as slices, epics and steps sized as issues. The design it builds on: `docs/appsec-platform.md` (where appsec lives), `docs/appsec-time-model.md` (how
time is recorded) and `docs/appsec-identities.md` (what everything is keyed by).

## What v1.0 is

Appsec v1.0 scans the repositories you choose and records, for the newest commit on each default branch and every
tag: an SBOM, known vulnerabilities in dependencies, committed secrets, code findings, and infrastructure and
container findings. You can triage what it finds, and it answers the first three questions of the SDLC graph:

1. Which of my repos, at which commits, include a package affected by CVE-X, and since when?
2. Which findings on this repo are open, and who suppressed which ones and why? (No SLAs in v1.0.)
3. For this release, what did we know when it shipped, and what do we know now?

**Appsec is a separate switch.** With it off, no appsec page, menu entry, CLI command, scheduled scan or scanner job
does anything, and the rest of gitlib is unchanged. Its data stays in `appsec.db` and comes back when it is switched
on again.

## Decisions made for this plan

Made by the owner on 2026-12-14.

| Question | Decision |
|---|---|
| What runs when appsec is off | Nothing: pages, menus, CLI commands, scheduled scans and scanner jobs all stop. Data is kept. Time off shows as "not scanned" in history |
| How the switch is set | Like the `[ai]` switch: a Settings page toggle applied without a restart, saved in `appsec-settings.json`, also settable as `[appsec] enabled` in `config.toml` or `GITLIB_APPSEC_ENABLED`. Environment, then Settings page, then `config.toml`. Off by default, and separate from `[ai]` |
| Running on the LAN without a login | Allowed as a beta. Secret values and the code around them are never stored or shown. A login comes before gitlib is ever reachable from the internet |
| Which repositories | Only the ones you add to a watched list, with bulk add from the repo list |
| Which commits | The newest commit on each watched repo's default branch when it changes, plus every new tag, on a schedule and on demand. Always a clean copy of the commit, never the working folder |
| What v1.0 scans | Dependencies and SBOM, secrets, code (SAST), and infrastructure and containers |
| How vulnerabilities are matched | Make an SBOM once per commit, then run a matcher over stored SBOMs on a schedule. Each match run is a recorded fact with the matcher's database version (amends the time model) |
| SLAs | Not in v1.0. Issues show their age |
| Dependabot watch | Stays where it is and works with appsec off. With appsec on, a dependency issue shows an open Dependabot PR as a fix in progress |

Smaller choices this plan makes (change any of them before the step starts):

- A scan writes its recording when it starts and appends an outcome row when it ends, so a scan that crashed shows
  as unfinished.
- Scanners run inside one **scan runner** service modelled on `apps/agent-worker`: only `web` talks to it, it
  publishes no port, and its image carries the scanner binaries copied from official images pinned by `@sha256:`
  digest. No container gets the Docker socket.
- The scan runner is under `profiles: [appsec]` in `docker-compose.yml`, so it is only built and started when you
  use appsec. The Settings page shows whether it is reachable, and `scripts/deploy.sh` warns when appsec is on but
  the runner is not running.
- The secret-hashing key lives in a file in the app home (mode 0600), is mounted read-only into the scan runner, and
  is included in backups. The runner hashes secrets and removes their values before anything reaches `web`.
- Severity: an advisory group takes the highest severity of its advisories; code and infrastructure findings use the
  scanner's level.
- Following local copies across moves reuses planning's matching, moved into a shared helper in `@gitlib/core`.

## Rules for every step

- **Behind the switch.** Every page, server function, CLI command and job checks the appsec switch. Off means
  `404` for appsec server functions (as `chat.server.ts` does for AI), no menu entries, and no jobs.
- **Facts are append-only** and written through recordings (`docs/appsec-time-model.md`).
- **Keys** follow `docs/appsec-identities.md`. A fact with no stable key is not recorded.
- **No secret values** or code around secrets in the database, logs, API responses or pages. A test asserts it.
- **Tests use fakes** for git, the scan runner and forges, as Dependabot's `DependabotBackend` and the agent worker's
  tests do.
- **Workflow and image pinning** follows `AGENTS.md`: actions and Docker images pinned by full SHA or digest.
- Each step updates the README or `docs/runbook.md` where it changes what a user sees or runs.

## Slices

Each slice ends with something usable. Steps are listed under their epics below.

| Slice | Delivers | Epics |
|---|---|---|
| 1. Switch and skeleton | The switch turns empty appsec pages and commands on and off | E1 |
| 2. First scan, end to end | Watch a repo, scan its default branch, see its SBOM and vulnerable packages | E2, E3, E4, E5 (steps 1–3), E7 (steps 1–2) |
| 3. Triage and the three questions | Dependency issues, suppressions, "since when", CVE search, release report | E5 (steps 4–6), E6, E7 (steps 3–4) |
| 4. Secrets | One issue per committed secret, across repos, with no values stored | E8 |
| 5. Code, infrastructure and containers | Semgrep findings, infrastructure misconfigurations, base-image vulnerabilities | E9, E10 |
| 6. Finish v1.0 | Exports, SBOM diffs, docs, a backup and restore check, a review of the LAN beta rules | E7 (step 5), E11 |

What can run at the same time:

- After slice 1: **E2 (data)** and **E4 (scan runner)** touch different files and can be built in parallel.
- **E3 (identities)** needs E2, and the planning change to the first-parent root commit (its own session and PR).
- **Slices 4 and 5** can run in parallel once slice 3 has the occurrence-to-issue pipeline they reuse.

## Epics and steps

### E1. Switch and skeleton

**Done** (slice 1).

1. **Core switch:** `[appsec] enabled`, `GITLIB_APPSEC_ENABLED` and `appsec-settings.json`, with the same precedence
   and source reporting as `loadAiConfig` and `ai-settings.ts`. Extract a shared switch helper if both can use it
   without changing the AI switch's behaviour. Tests for each source and for bad values.
2. **Settings page toggle** using the existing `Switch`, applied without a restart, with the "set by environment, can
   only be changed there" message the AI toggle has.
3. **`packages/appsec`** (`@gitlib/appsec`) workspace package wired into build, test and typecheck, plus a test that
   fails if `packages/core` imports `@gitlib/appsec`.
4. **Web gating:** a Security entry in `NavBar` and an empty `/security` route only when on; a `requireAppsec` guard
   that makes appsec server functions return 404 when off; a Security tab on the repo page, hidden when off.
5. **CLI gating:** `gitlib appsec status`; every other `gitlib appsec` command exits with a message saying appsec is
   off and how to turn it on.

Done when: the Settings toggle shows and hides all appsec UI without a restart, nothing appsec-related responds when
off, and the README describes the switch.

### E2. Data foundation (time model)

**Done** (slice 2).

1. **`appsec.db`**, opened only when appsec is on and created on first use, with a migrations runner like planning's.
2. **`recordings`** with `recorded_at` that never goes backwards, set inside `BEGIN IMMEDIATE`; a recording row at
   start and an appended outcome row at the end.
3. **Append-only triggers** for fact tables and the `purge_in_progress` purge path, with tests.
4. **"As of" helpers** in `@gitlib/appsec` (newest row per key at or before a time) and `*_current` views.
5. **Backups** include `appsec.db`.

Done when: facts can be written and read as of any time, updates and deletes are rejected, and backups include
`appsec.db`.

### E3. Identities and the watched list

**Done** (slice 2; the default branch followed was changed in the v1.0 gaps, below).

Needs E2 and the first-parent root-commit change.

1. **Lineage** for each copy: the shared first-parent root function, default-branch resolution and shallow-clone
   detection, recorded as facts.
2. **Local copies** with a gitlib-assigned ID, followed across moves by planning's matching, moved into a shared helper.
3. **Forge copies** keyed by provider, host and numeric repository ID from the GitHub or GitLab API, linked to local
   copies through their remotes.
4. **Watched list:** add and remove as recorded facts; bulk add on the repo list; `gitlib appsec watch add`,
   `remove` and `list`.
5. **Refs and releases:** observations of default-branch tips and tags; releases with their ship time and its source
   (hand-set, then forge, then first time the tag was seen, marked approximate).

Done when: every watched repo has its lineage, copies, refs and releases recorded, and they survive a move.

### E4. Scan runner

**Done** (slice 2).

Can start in parallel with E2 after slice 1.

1. **Tool check:** done for Syft, OSV-Scanner, Gitleaks, Trivy and Semgrep (see "Tool check results"). Still to do:
   the infrastructure scanner, and which Syft catalogers can leave a package without a purl.
2. **`apps/scan-runner`**, modelled on `apps/agent-worker`: an HTTP contract shared with `web` (`contract.ts`), a job
   queue, hardening like the agent worker's (`no-new-privileges`, dropped capabilities), and tests with fake tools.
3. **Image:** scanner binaries copied from official images pinned by digest; the repos directory mounted read-only.
4. **Clean copies:** `git archive <sha>` into a per-job directory that is deleted afterwards; a history mode for
   secret scanning that reads the repository without changing it.
5. **OSV database snapshots:** the runner downloads each ecosystem's `all.zip` from OSV, keeps it as a snapshot
   identified by its content hash and download time, refreshes it when OSV's `modified_id.csv` change feed shows
   changes, and runs OSV-Scanner offline against a snapshot. OSV-Scanner's output does not say which database it
   used, so the snapshot's hash and time are what each match run records as its database version.
6. **Compose:** the service under `profiles: [appsec]`; runner status on the Settings page; a warning from
   `scripts/deploy.sh` when appsec is on and the runner is not running. (The Settings and deploy parts need E1.)

Done when: `web` can ask the runner to run a tool on a commit and get structured results back, and tests cover it
with fakes.

### E5. Dependencies and SBOM

**Done** (steps 1–3 in slice 2, 4–6 in slice 3).

Needs E2, E3 and E4.

1. **Scan pipeline:** a scheduler for tips and tags modelled on `DependabotScheduler`, a "Scan now" button, a lease
   shared with the CLI, and a recording for every attempt, including failures and skipped repos.
2. **SBOM:** CycloneDX from Syft; purls normalised; stored once per content hash with one observation per commit;
   package components without a purl recorded as unmatchable. Syft's operating-system and file components are not
   packages and are skipped.
3. **Matching:** OSV-Scanner (`scan source -L bom.cdx.json`, offline against a snapshot) over stored SBOMs after
   each new SBOM and daily; results recorded with the snapshot's hash and time. Its output carries each advisory's
   full OSV record, stored as advisory versions (ID, aliases, published, modified, withdrawn). OSV publishes only the
   current version of an advisory, so gitlib's history of one starts at its first sync.
4. **Vulnerability groups** from aliases, worked out as of a time; display IDs; group severity.
5. **Dependency issues** (lineage, manifest, package, first advisory ID) and occurrence-to-issue links as recorded
   facts; licence data from the SBOM.
6. **"Since when":** the earliest commit on the default branch whose lockfile has the affected version.

Done when: each watched repo's tip and tags have SBOMs, vulnerable packages and dependency issues, and new advisories
show up on old commits without rescanning.

### E6. Triage

**Done** (slice 3).

1. **Suppressions** as OpenVEX statements (status, justification, reason, effective dates), lineage-wide by default
   with a per-copy override, and backdated entries flagged.
2. **Merging and splitting issues,** and corrections to advisory aliases.
3. **Dependabot link:** a dependency issue shows an open Dependabot PR for that package as a fix in progress.
4. **Issue age** on every open issue.

Done when: you can suppress, unsuppress, merge and split issues, and the history shows who did what, when and why.

### E7. Pages and reports

**Done** (slices 2, 3 and 6).

Built alongside the slices.

1. **Security overview** (slice 2): watched repos, last scan and failures (coverage), open issues by kind and severity.
2. **Repo Security tab** (slice 2): open issues and their history.
3. **CVE exposure search** (slice 3): question 1, with "since when".
4. **Release report** (slice 3): question 3, with "gitlib knew at ship time", "publicly known at ship time", "known
   now" and "learned since shipping", and "not scanned by ship time" where it applies.
5. **SBOM view and exports** (slice 6): an SBOM per commit, the difference between two releases, and exports as
   CycloneDX or SPDX, findings as SARIF, JSON or CSV, and triage as OpenVEX.
   *Built 2026-12-18 (`packages/appsec/src/exports`): see "As built (slice 6: the SBOM view, the SBOM difference and
   exports)" in `docs/appsec-time-model.md`.*

### E8. Secrets

**Done** (slice 4).

1. **The hashing key:** a file in the app home (mode 0600), mounted read-only into the runner, included in backups.
2. **Gitleaks through the runner:** the full history when a repo is first watched, then the new commits between
   scanned tips. Gitleaks runs unredacted inside the runner, because `--redact` would leave nothing to hash; the
   runner hashes each `Secret` and removes `Secret` and `Match` before returning results. Gitleaks' own `Fingerprint`
   contains the line number, so it is kept only as occurrence data, never as the issue key.
3. **Secret issues:** one per secret across all repos, with occurrences (commit, file, line) and a rotation status you
   set.

Done when: a committed secret shows up once however many places it appears, and a test proves no value or snippet is
stored or returned.

### E9. Code scanning

**Done.**

Built in slice 5 (2026-12-17); see "Slice 5 decisions" below.

1. **Semgrep** (Community Edition) in the runner; JSON or SARIF parsed. Decide the rule source first: Semgrep's
   official rules are under the Semgrep Rules License (internal business use only, no redistribution, not offered as
   a service), so they must not be baked into an image that is published, and they would rule out a hosted product.
   *Built with Opengrep instead, the LGPL fork of Semgrep CE, and GitLab's SAST rules (owner's decision).*
2. **Fingerprints:** without a Semgrep login its output has no fingerprint and no code lines, so gitlib computes the
   fingerprint from the clean copy of the commit (its design is decided in this step); file renames followed between
   scanned commits.
3. **Rule aliases** recorded when a scanner upgrade renames rules.

### E10. Infrastructure and containers

**Done.**

Built in slice 5 (2026-12-17); see "Slice 5 decisions".

1. **Infrastructure scanning** of Dockerfiles, Compose files and other configuration, with the tool chosen in E4
   step 1 and an issue key decided here (lineage, file, rule, resource). Trivy's configuration scanning is the first
   candidate; malicious Trivy releases were published in March 2026, so it is pinned by digest like every image.
2. **Base images:** images named in Dockerfiles get an SBOM and go through the same matcher. Pulling images is
   limited by a size and a schedule.

### E11. Finish v1.0

**Done** (2026-12-18).

1. README and `docs/runbook.md`: turning appsec on, the compose profile, the watched list, what is stored.
   *Done: README "What appsec stores, and what it never does" and the CLI list; runbook "Appsec: turning it on" and
   "Check appsec after a restore".*
2. A backup and restore check, including the secret-hashing key.
   *Done on a real stack: five watched repositories, scans, suppressions, merges, alias corrections, rotation
   statuses and a ship time; backup, every volume deleted, restore. The restored `appsec.db` equals the archive's in
   all 32 tables, every read came back the same, and a secret committed again after the restore joined its old issue.
   It found one bug, fixed: the restored key lost the `appsec-key` volume's group, so the runner could not read it.*
3. A review of the LAN beta rules: no secret values anywhere, and appsec truly idle when switched off.
   *Done: both hold; what anyone on the LAN can do without a login is listed in `docs/appsec-platform.md`, decision 7.*

## Tool check results

Checked 2026-12-14 against each project's source and docs.

| Tool (version) | What matters for this plan |
|---|---|
| OSV-Scanner (v2.7.1) | Scans CycloneDX and SPDX SBOMs with `scan source -L <file>`; the file name must follow the format's convention (for example `bom.cdx.json`) and packages need purls. JSON output carries each advisory's full OSV record (aliases, published, modified, withdrawn). Offline mode (`--offline-vulnerabilities`, local databases) works, but the output does not say which database was used. Image `ghcr.io/google/osv-scanner` |
| Syft (v1.57.2) | `syft dir:<path> -o cyclonedx-json`. Package components carry a purl when one is known; the OS and file components never do. `serialNumber` and `metadata.timestamp` change on every run. Lockfiles' own projects (npm, Yarn Berry, uv, pom.xml, .deps.json, Cargo, Gemfile.lock) are listed as ordinary `library` components, and the CycloneDX output does not mark them; `-o syft-json=<file>` in the same run does (checked 2026-12-16; see `docs/appsec-time-model.md`, "As built (the repository's own packages)"). Images `anchore/syft`, `ghcr.io/anchore/syft` |
| OSV.dev | Publishes only the current version of each advisory (API and bulk exports). A change feed, `modified_id.csv`, lists records by modification time. Keep our own snapshots |
| Gitleaks (v8.30.1) | `gitleaks dir <path>` for files, `gitleaks git <repo>` with `--log-opts` for history. JSON has `Secret`, `Match`, `Fingerprint` (`commit:file:rule:line`, so it changes when a line moves). `--redact` replaces the secret, leaving nothing to hash. Images `zricethezav/gitleaks`, `ghcr.io/gitleaks/gitleaks` |
| Trivy (v0.77.0) | `trivy sbom <file>` works, but there is no aliases field (CVE first, other IDs in `VendorIDs`). Malicious releases v0.69.4–v0.69.6 were published in March 2026; digest-pinned images were not affected. `trivy config` (checked 2026-12-17): offline with `--skip-check-update` (checks compiled in), JSON per file with `ID` (`DS-0002`), `Namespace` (`builtin.dockerfile.DS002`, stable), `CauseMetadata.Resource` for Terraform, none for Dockerfiles and Kubernetes; `Message` and `CauseMetadata.Code` quote the file. No Compose checks |
| Syft registry source (v1.57.2), checked 2026-12-17 | `syft registry:<image>@<digest>` pulls with its own client, no Docker daemon; needs the system's CA certificates (`ca-certificates` in the runner image). alpine:3.20 (3.6 MB): 92 components in 4 s |
| Semgrep CE (v1.189.0) | No `partialFingerprints`; without a login the fingerprint and code lines read `"requires login"`. Engine is LGPL-2.1; official rules are under the Semgrep Rules License (internal use only, no redistribution, not as a service). Image `semgrep/semgrep` |
| Opengrep (v2.1.0), checked 2026-12-17 | LGPL-2.1, no image: release binaries with SHA-256 digests and cosign signatures. `opengrep scan --config <dir> --json`: `check_id` is the rule's file path, dotted, then its id; `extra.lines` holds the matched code and `extra.message` can quote it; `extra.fingerprint` is a SHA-512 that includes the path. Without a `.semgrepignore` it skips tests, `node_modules`, build output, vendored and minified files; a repository's own `.semgrepignore` replaces that list (so the runner deletes it from its copy: owner's decision, 2026-12-18). It exits at once when `XDG_CONFIG_HOME` names a folder that is not there. GitLab's SAST rules load and run under it (413 after selection) |

## Not in v1.0

- SLAs and overdue lists.
- The query layer beyond `*_current` views and the reports above (v2.0, the SDLC graph).
- Push-to-deploy, fix generation and the purple-team lab (later milestones).
- A login (needed before any internet exposure, not for the LAN beta).

## Slice 5 decisions

Made by the owner on 2026-12-17, from the research in the slice 5 session (licences read from each project's own
repository that day):

| Question | Decision |
|---|---|
| Code-scanning engine and rules (E9 step 1) | **Opengrep** (LGPL-2.1, release binary pinned by SHA-256) with **GitLab's SAST rules** (gitlab-org/security-products/sast-rules, pinned at a tag's commit), built into the runner image. Only the files whose own licence line is MIT, Apache-2.0 (rules ported from gosec) or LGPL-3.0 (`rules/lgpl`): publishable and usable in a hosted product. Left out: `rules/lgpl-cc` (Commons Clause), `rules/gitlab` (GitLab's paid-edition licence), the GPL-2.0 rules ported from flawfinder, and rules about hard-coded secrets. Not chosen: the `opengrep-rules` that CI uses (LGPL-2.1 plus Commons Clause, so no paid hosted product; archived 2025-11-28), and Semgrep's own rules (internal use only) |
| Infrastructure scanner (E4 step 1) | **Trivy** v0.77.0 by image digest, offline with its built-in checks (Apache-2.0, checks MIT), plus a small set of **Compose rules written for gitlib**, run with Opengrep: Trivy and Checkov have no Compose checks. Not chosen: KICS (covers Compose, but its official images were poisoned in April 2026 and recent releases ship no binaries) and Checkov |
| Code issue key (E9 step 2) | Lineage + rule + file (renames followed between scanned commits) + a fingerprint of the matched lines from the clean copy, whitespace-insensitive, with a counter for identical matches. No code leaves the runner |
| Infrastructure issue key (E10 step 1) | Lineage + file + rule + resource; without a resource, a fingerprint of the flagged lines; without lines, the file alone |
| Base images (E10 step 2) | Every registry image in a Dockerfile `FROM`; images over 1 GiB compressed skipped; tags re-resolved at most daily; one SBOM per image digest. Their vulnerabilities are dependency issues keyed by Dockerfile path + image name (no tag) |

## v1.0 gaps decisions

Made by the owner on 2026-12-18, from what the slice 3–5 sessions and the first real end-to-end scan wrote up:

| Question | Decision |
|---|---|
| Which tip appsec scans | The **newest remote default branch**: of every remote's `HEAD`, the one whose tip has the others' in its history (`gitlab/main` when the GitHub mirror lags). Ties keep the branch followed before, else origin's; diverged remotes follow origin's. Without a remote default branch, `main`, then `master`. The watched list, the repo's Security tab and `watch list` **warn** when another remote's default branch or local `main` has commits the scanned tip lacks. Not chosen: the upstream of local `main` (still `origin/main` in every clone), local `main` (weeks behind in the owner's clones), a remote set per repository |
| A repository's own `.semgrepignore` | **Ignored**: the runner deletes it from its copy before Opengrep runs, so Opengrep's default skip list applies, as a committed `.gitleaks.toml` is ignored |
| Rescans after a scanner or rules upgrade | **Default-branch tips automatically**, on the next pass, when the runner's Syft, Opengrep, Trivy, code rules or Compose rules differ from the ones the tip's newest scan used. Tags only on demand (`gitlib appsec scan --rescan`, **Rescan tags** on the repo's Security tab), so release reports read as before. Secret history is not rescanned |

## Open items, decided in their step

- ~~The Semgrep rule source and its licence (E9 step 1).~~ Decided: see "Slice 5 decisions".
- ~~The fallback fingerprint for code findings (E9 step 2).~~ Decided: see "Slice 5 decisions".
- ~~Issue keys for infrastructure and container findings (E10 step 1).~~ Decided: see "Slice 5 decisions".
- ~~Which tools pass the tool check (E4 step 1).~~ Done: see "Tool check results".
- How long old observations are kept: after v1.0, in [Open decisions](#open-decisions).

## Open decisions

Choices the slices made themselves and flagged for the owner, collected from their merge requests and hand-over notes
on 2026-12-18. Each row says what v1.0 does.

**The owner's answers (2026-12-19):** keep every row as built for v1.0. Row 2 changes after v1.0: a tag that existed
before its repository was first watched takes its annotated tag's tagger date (else its commit date) as an
approximate ship time, through a new release source and a migration. Rows 5, 9 and 11 (schedule settings, key
rotation, private registries) were offered as changes and not chosen. A change to a
key or a hash (rows marked *key*) changes identities, so it needs a migration or a fresh start of that data.

| # | Question | What v1.0 does (the default) | Where |
|---|---|---|---|
| 1 | The lineage rule's fallbacks | Remote default branches (`refs/remotes/*/HEAD`), then `main`, then `master`. Not `init.defaultBranch`: a local-only repo on `trunk` can't be scanned | E3 |
| 2 | Ship time of a tag with no release and no time set | When gitlib first saw the tag, marked approximate, so tags that existed before watching all get the watch time. **After v1.0 (done):** the tagger date (else the commit date) for those tags, as the approximate `tag_date` source (appsec migration 10); watched repositories get theirs on their next sync | E3, time model decision 2 |
| 3 | The CLI and forges | The CLI never asks GitHub or GitLab; forge copies and release times come from the web app only | E3 |
| 4 | *Key:* what the SBOM hash covers | Every component's purl, locations and licences (more than `appsec-identities.md` said), so a moved lockfile is a new SBOM. Locked by a literal hash in a test | E5a |
| 5 | Scan schedule and limits | A full pass every 6 h after the last one ends, newly watched repositories within a minute, re-match about daily, 30 min back-off when the runner is unreachable, at most 20 commits per repository per pass. Constants, no setting | Slice 2 |
| 6 | *Key:* dependency issue keys and handles | Lineage + manifest (first Syft location) + package + first advisory, hashed; shown as 12-character handles, 6 or more accepted | Slice 3a |
| 7 | What closes an issue, and where triage applies | `not_affected` and `fixed` close it; `affected` and `under_investigation` keep it open. Open means at a default-branch tip. Alias corrections apply to every repository; the Dependabot link matches repository and package name, not the manifest | Slice 3a |
| 8 | "Since when" | Worked out on read from git history (not recorded): the start of the unbroken first-parent run of the exact affected version | Slice 3b |
| 9 | Rotating the secret-hashing key | No rotation: the key is never remade by itself; `secret-key --new` starts over and every secret found again is a new issue | Slice 4, identities open question 1 |
| 10 | Secret scanning limits | `gitleaks:allow`, `.gitleaks.toml` and `.gitleaksignore` ignored; secrets have severity "unknown"; at most 2,000 commits a job, an hour for a full history | Slice 4 |
| 11 | Base images | `linux/amd64` unless the `FROM` says otherwise, 1 GiB limit, 10 lookups a pass, public registries only (no private ones) | Slice 5 |
| 12 | Export formats | SPDX 2.3 (not 3.0); CycloneDX as stored; OpenVEX for dependency issues only, without purl qualifiers; secrets exported by issue id, never their hash | Slice 6 |
| 13 | GitHub Actions in SBOMs | Listed but never matched (no OSV-Scanner version can), shown as "not checked". An upstream issue or gitlib's own matcher would fix it | E2E check |
| 14 | Release times with two forges | From the forge of the remote whose default branch is scanned, then origin's, tag by tag | v1.0 finish |
| 15 | A login | None in v1.0 (decision 7's beta). Setting `GITLIB_APPSEC_ENABLED` locks the switch; the runbook recommends it on a LAN | Platform decision 7 |
| 16 | How long observations are kept | Forever: nothing is pruned | After v1.0 |
