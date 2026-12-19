# Appsec data: identities

Status: **decided** (2026-12-10): the identity scheme below and the four decisions under "Decisions". Repositories,
copies, refs and releases are built (E3, see "As built"), and so are dependency issues (E5 step 5, see "As built
(dependency issues)"), secret issues (E8, see "As built (secrets)"), code issues (E9, see "As built (code issues)")
and infrastructure issues and base images (E10, see "As built (infrastructure issues and base images)").
Companion to `docs/appsec-time-model.md`, which needs stable keys for every fact, and to the proposed appsec decision
in `docs/appsec-platform.md`.

## Context

The time model keeps every fact for good and reads it "as of" a time. That only works if the thing a fact is about
keeps the same key: a repository that moves, a vulnerability that gets a CVE after its GHSA, or a finding whose line
shifts must not turn into something new.

What gitlib uses today:

- **`repos` in `gitlib.db`** has one row per path (`UNIQUE(root_path, relative_path)`). A repository that moves
  gets a new row.
- **A root commit**, cached on `repos.root_commit` and `planning_repos.root_commit`, lets planning follow a moved
  repository. When more than one repository could be the one that moved, planning asks.
- **GitHub data** (`github_community_profiles`, `github_repo_snapshots`) is keyed by the lowercased `owner/repo`
  slug.

Two of these are not stable enough to be permanent keys:

- The root commit comes from `git rev-list --max-parents=0 HEAD`, taking the lowest SHA when there are several
  (`rootCommitOf` in `packages/core/src/app.ts`). It depends on the branch that is checked out (an orphan branch
  such as `gh-pages` has its own root), and merging an unrelated history whose root has a lower SHA changes it.
  Planning tolerates this because it asks when unsure; a permanent key cannot.
- Slugs change when a repository is renamed or transferred. GitHub and GitLab give every repository a numeric ID
  that does not.

## Principles

1. **Facts about code are keyed by commit.** A commit SHA is derived from the commit's content, so a fact about
   commit `abc123` is the same in every clone and fork that has it, and is stored once.
2. **Things defined by content are keyed by a hash of a normalised form,** not of the file as produced. SBOMs are
   the main case.
3. **Things from outside keep their source's own stable ID:** an advisory's ID, a forge's numeric repository ID, a
   forge release ID.
4. **gitlib assigns an ID only where nothing stable exists,** such as a local clone, which has no identity of its
   own.
5. **Display names are never keys:** slugs, a vulnerability's preferred ID, a repository's folder name.
6. **Links between identities are recorded facts** under the time model: which lineage a copy belongs to, which
   advisories are aliases, which issue an occurrence belongs to. They can change and be corrected without
   rewriting history.

## Repositories: lineage, copy, commit

| Level | What it is | Key |
|---|---|---|
| **Lineage** | A project's history, shared by its forks, clones and mirrors | Its **root commit**, reached by following first parents from the default branch |
| **Copy** | One place the history lives: a local clone, or a repository on a forge | Local clone: an ID gitlib assigns, followed across moves as planning follows repositories today. Forge repository: provider + host + the forge's **numeric repository ID**, with the slug kept as data |
| **Commit** | One snapshot of the code | Its full SHA |

What belongs where:

- **Commit:** SBOMs, scanner findings and other facts derived from code.
- **Copy:** refs, releases, remotes, the default branch, and which local clone tracks which forge repository.
- **Lineage:** what reports mean by "my repositories", and where triage decisions attach by default (decision 2).

### The lineage root

```sh
git rev-list --first-parent --max-parents=0 <default-branch>
```

Following first parents only walks the default branch's own line of history, so an orphan branch or a merged-in
unrelated history cannot change the answer. On this repository it returns the same root as today's command, in about
10 ms. The full set of roots is kept as data.

The default branch is a forge copy's default branch when a local clone tracks one (`refs/remotes/<remote>/HEAD`).
With several remotes, the newest: the one whose tip has every other remote's default-branch tip in its history (as
built 2026-12-18: a clone that pushes to GitLab and keeps GitHub as a push mirror otherwise followed the mirror,
which lags until fetched). Remotes on the same commit keep the branch followed before, else origin's; remotes that
have diverged follow origin's, and the scanned tip is shown as behind the other. For a local-only repository it is
`main`, else `master`. The lineage root does not depend on which remote is picked: they share one first-parent
history.

### Edge cases

- **Shallow clone:** its oldest commit is where the history was cut off, not the real root. Its lineage is
  provisional until it can be resolved through the forge copy it tracks, or the clone is deepened.
  (`git rev-parse --is-shallow-repository` tells which.)
- **Empty repository:** a copy with no lineage until its first commit.
- **Rewritten history** (`git filter-repo` or BFG, often used to purge a secret): every SHA changes, so it is a new
  lineage. Old facts stay on the old commits, which is correct because they describe that code. You record that the
  new lineage replaces the old one; gitlib suggests it when a copy at the same path or remote changes root.
- **Imported histories** (subtree merges): ignored by the first-parent walk. A rule such as "repositories that share
  any root are the same lineage" would wrongly join unrelated projects.

## Packages

- Packages are identified by **purl**, normalised with a purl library rather than by hand, because the rules differ
  by ecosystem (PyPI name normalisation, npm scopes and so on).
- Two keys: the **package** (purl without a version), for "which repositories use X?", and the **package version**
  (purl with a version), for matching advisories.
- Qualifiers that change which advisories apply, such as an OS package's distribution, are part of the key. Other
  qualifiers are kept as data.
- A component with no purl (vendored source, a copied binary) is recorded by name, version and file hash, marked as
  **unmatchable**, and counted in coverage reports.

## Vulnerabilities

- Each advisory is keyed by **its own ID**: `GHSA-…`, `PYSEC-…`, `GO-…`, `RUSTSEC-…`, `CVE-…`.
- A **vulnerability** is the group of advisories linked through OSV's `aliases` field, worked out as of a time,
  because aliases are added over time. The `related` field never joins a group.
- The ID shown is the CVE if the group has one, else the GHSA, else the source's own ID. It is never used as a key:
  a GHSA often gets its CVE later, which would change the key.
- Your corrections ("these two are the same", "these are different") are recorded facts and take precedence over the
  feed's aliases.

## Findings: issues and occurrences

- An **issue** is what you triage, suppress and hold to an SLA. Its key is the `finding_key` used in the time model.
- An **occurrence** is one place an issue shows up at a commit, from one scan.
- **Which issue an occurrence belongs to is a recorded fact,** written by the matcher (with its version) or by you.
  The matcher can improve, and you can merge or split issues, without rewriting history.

| Kind | Issue key | Notes |
|---|---|---|
| **Dependency** | lineage + manifest path + package (no version) + the first advisory ID that matched | Upgrading to a version that is still vulnerable stays the same issue. A second, non-aliased advisory on the same package is a second issue; views group issues whose advisories are aliases (decision 3) |
| **Code** | lineage + scanner rule ID + fingerprint | The fingerprint is the scanner's own when its SARIF output has one (`partialFingerprints`); otherwise gitlib hashes the rule and the surrounding code, without line numbers. File renames are followed with git's rename detection between scanned commits. Rules renamed by a scanner upgrade get recorded alias entries |
| **Secret** | detector type + a **keyed hash** of the secret's value, across all repositories | One issue per secret, wherever it appears (decision 4). Occurrences are commit + file + line. Whether the secret has been rotated belongs to the issue |

The secret hash is an HMAC with a key stored outside the database, never a plain hash. Anyone holding a database of
plain hashes could guess a weak secret (a password, a short token) and confirm the guess. The secret's value is never
stored.

## Other identities

| Thing | Key |
|---|---|
| Commit | Full lowercase SHA: 40 hex characters, or 64 in a SHA-256 repository. Never shortened |
| SBOM | Hash of the normalised component list: each component's type, purl, name, version, file hashes, locations, licences and whether it is the repository's own, sorted (`SBOM_NORMALISATION` 2 in `dependencies/sbom.ts`). Locations and licences are in it so per-manifest issues and licence data come from this commit's SBOM; a moved lockfile makes a new SBOM (owner's decision, 2026-12-19). Not a hash of the document: a CycloneDX document carries a `serialNumber` and a timestamp that differ on every run, so it would never deduplicate |
| Ref | Copy + full ref name (`refs/tags/v1.0`, `refs/heads/main`) |
| Release | Copy + tag name, plus the forge's release ID where there is one |
| Build output (v3.0) | `sha256:<hex>` digest, as OCI images and in-toto attestations use |
| Actor | A prefixed name: `user:…`, `job:…`, `scanner:…`, `agent:…` (an AI agent that proposes a fix). These can map to accounts later |

## Decisions

Made by the owner on 2026-12-10.

1. **The lineage root is the first-parent root of the default branch,** not the lowest root reachable from `HEAD`.
2. **Triage decisions attach to the lineage by default,** so a suppression covers every clone and fork. A decision
   can instead be scoped to one copy, for example a fork whose code has diverged; for that copy it takes precedence
   over a lineage-wide decision on the same issue.
3. **Dependency issues are one per manifest:** the same vulnerable package in two manifests of one repository is two
   issues, each triaged on its own.
4. **Secrets are one issue per secret across all repositories:** the same key committed in three repositories is one
   secret to rotate, with occurrences in each.

## Consequences

- **Planning should switch to the same lineage root** so that planning and appsec agree on what a repository is. That
  is a separate change: update `rootCommitOf`, recompute the cached `repos.root_commit` and
  `planning_repos.root_commit` values, and keep planning's "ask when unsure" behaviour.
- Existing GitHub tables keyed by slug stay as they are. Appsec stores the numeric repository ID and keeps the slug
  as data.
- Every appsec fact table references one of these keys; a fact with no stable key is not recorded.

## Open questions

1. **The HMAC key for secrets:** where it lives (the app home, outside `appsec.db`), whether `backup.ts` includes it
   (without it, secrets found after a restore cannot be matched to earlier ones), and how it is rotated.
2. **The fallback fingerprint for code findings:** answered by E9 (owner, 2026-12-17): see "As built (code issues)".
3. **Container images and infrastructure-as-code findings:** answered by E10 (owner, 2026-12-17): see "As built
   (infrastructure issues and base images)".
4. **Following a local copy across moves:** answered by E3: planning's matching moved into a shared helper,
   `matchMovedRepos` in `@gitlib/core` (`GitLibApp.followMovedRepos`), which both use. See "As built".

## As built (E3)

Repositories, copies, refs and releases are built in `packages/appsec/src/identities` (appsec migration 2). Where it
fills in what this note left open:

- **Copy keys** are text: `local:<uuid>` for a clone, `<provider>:<host>:<numeric id>` for a forge repository
  (`github:github.com:1296269`). Fact tables: `local_copies` (where a clone is; a row per move), `forge_copies`
  (slug, default branch and address as data), `copy_remotes` (which forge repository each remote of a clone names),
  `copy_lineages`, `watched_copies`, `ref_observations` and `releases`.
- **No lineage, no lineage row.** A clone that is shallow, has no default branch (a remote's `HEAD`, `main`, `master`;
  `init.defaultBranch` is not tried) or has no commits gets no `copy_lineages` row. It stays watched and is shown as
  "can't be scanned", with the reason from `inspectLineage` in `@gitlib/core`. Its refs are still recorded: they have
  keys of their own.
- **Following moves:** only watched clones with a recorded lineage are followed. Every path a known clone is at, watched
  or not, is claimed, as archived planning repos claim theirs. A clone found at its path stays the same copy even if
  its root changes there (a rewritten history shows as a new `copy_lineages` row). Relinking by hand is
  `gitlib appsec watch relink`.
- **A forge copy's lineage** is recorded only when the clone's default branch came from that remote's `HEAD` and
  the forge names the same branch as its default.
- **Refs** followed are the default branch (by the branch the newest remote `HEAD` points at, e.g. `refs/remotes/gitlab/main`)
  and every tag that names a commit. A row is written when a ref is first seen, moves, or goes; "gone" also covers a
  branch that stopped being the default. When gitlib looked is in the sync job's recordings.
- **Releases** have one row per source. Forge rows are on the forge copy (with GitHub's release ID; GitLab releases
  have none). `tag_seen`, `tag_date` and `manual` rows are on the clone. A clone's release list takes each tag it has
  seen and its ship time from manual, then a forge release, then `tag_date`, then `tag_seen`.
- **`tag_seen`** is written for every tag, at the sync that first sees it. **`tag_date`** (appsec migration 10, after
  v1.0) is written only for a tag that was already there at the copy's first sync, the sync that recorded its first
  refs: its `tag_seen` time is that sync's. Its ship time is the annotated tag's tagger date, else the tagged commit's
  committer date (a lightweight tag's own commit), as `git for-each-ref` reads them; both are approximate. A tag first
  seen by a later sync keeps `tag_seen` whatever date it carries, since gitlib then saw it close to when it was made.
  A date after the tag's `tag_seen` time (a wrong clock where it was made) is not used. Copies first synced before
  migration 10 get their `tag_date` rows on their next sync, for the tags of their first sync still in the clone (a
  deleted tag keeps `tag_seen`); the rows are recorded at that sync, so "as of" reads before it still give the watch
  time. A tag date is written once and not rewritten if the tag moves. The forge release comes from the forge copy of
  the remote whose default branch is followed (`gitlab` for `refs/remotes/gitlab/main`), else from the one `origin`
  names, tag by tag (`releaseRemotes`; changed 2026-12-18, when appsec started following GitLab while GitHub is a
  mirror). A forge release is retracted only when the forge's list was complete.
- **Forge lookups** happen in the web app, through gitlib's own GitHub and GitLab clients. The CLI has none: its
  syncs neither add nor remove forge links. Remote URLs are never stored, because they can carry credentials; only
  the host and path from the landing page are used.
- **Actors:** a person acting through a client is `user:cli` or `user:web` (no login yet). Syncs are
  `job:identity-sync`, with what started them (`watch`, `rescan`, `web`, `cli`, `relink`) in the recording's detail.

## As built (dependency issues: E5 step 5)

Dependency issues and their occurrences are built in `packages/appsec/src/issues` (appsec migration 5). Where it fills
in what this note left open:

- **Issue keys are hashes.** Every kind shares one `issues` table, so a key is the SHA-256 of `gitlib-issue-v1`, the
  kind, the lineage root and the key's parts, with the parts kept beside it as JSON. A dependency issue's parts are
  the manifest path, the package and the first advisory. Pages and the CLI show its first 12 characters; any unique
  prefix of 6 or more names it.
- **The manifest path** is the component's Syft location, as a repository path. Checked against syft 1.57.2 (the scan
  runner's pinned image) on a tree with two `package-lock.json` files, a `requirements.txt` and a `go.mod`: each package
  component has one `syft:location:0:path`, written from the root of the scanned copy with a leading slash
  (`/services/api/package-lock.json`); the lockfile is the location when there is one (a `package.json` beside it is not
  listed); and the same package and version in two lockfiles is two components, one location each. gitlib's own tree
  gave 679 package components, every one with exactly one location. So the manifest is the first location in sorted
  order with the leading slash removed, and "" when Syft gave none.
- **The package** is the component's purl without version or qualifiers (`package` in `sbom_components`). A match run
  names packages as OSV does, so a finding is tied to the SBOM components it is by `purlOsvKey`, the same comparison the
  match run uses for its `purl` column. That column is NULL when one finding is several components (two lockfiles, or
  two builds of one version); every one of them is its own occurrence, so the NULL needs no fallback there. Only a
  finding that no component matches falls back, to `osv:<ecosystem>/<name>` with no manifest.
- **"The first advisory that matched"** is the advisory of the first occurrence sorted into the issue. A later
  occurrence of the same lineage, manifest and package goes to the issue keyed by its own advisory if there is one,
  else to the oldest issue whose advisory is in the same vulnerability (alias group, with your corrections, as of
  then), else starts its own. Occurrences found together are taken in advisory id order.
- **An occurrence key** is the SHA-256 of `gitlib-occurrence-v1`, the kind, the lineage and the occurrence's parts (for a
  dependency: SBOM, component position, advisory, and the matcher's ecosystem, name and version).
- **Statements attach to the lineage by default** (scope `lineage`), and to one copy when you choose (scope = its copy
  key), which takes precedence there (decision 2).

## As built (secrets: E8)

Secret issues and their occurrences are built in `packages/appsec/src/secrets` (appsec migration 7). Where it fills in
what this note left open:

- **The issue key** is the issue key of kind `secret` with no lineage, over the Gitleaks rule and the keyed hash
  (`gitlib-issue-v1`, as every kind). Its parts are `{rule, hash}`; the hash is never shown, and the handle is the key's
  first 12 characters as for every issue. The rules take the natural key only: there is nothing to group, as aliases
  group dependency issues. One credential matched by two rules is two issues, which you can merge.
- **The keyed hash** is HMAC-SHA256 with the secret-hashing key over `gitlib-appsec-secret-v1\n` and the secret's value,
  made in the scan runner (`packages/appsec/src/scan-runner/secret-hash.ts`, shared by the runner and appsec). The
  value never leaves the runner.
- **The key** lives in the app home as `appsec-key/secret-hash.key`, outside `appsec.db`, and backups include it (open
  question 1, as the plan decided it). How the key itself is rotated is still open: gitlib never replaces it, and a
  new key makes every secret found from then on a new issue. See `docs/runbook.md`, "Secret scanning".
- **An occurrence** is lineage + commit + file + line + column + rule + keyed hash (`gitlib-occurrence-v1`). Gitleaks'
  fingerprint is kept with it as data only. A file path that contains the secret is stored as "path withheld".
- **Rotation status** (not rotated, in progress, rotated, not a secret) belongs to the issue, as the table above says;
  merging two secret issues makes the target's status cover both.
## As built (code issues: E9)

Decided by the owner on 2026-12-17, with the rule source (Opengrep with GitLab's SAST rules, MIT, Apache-2.0 and
LGPL-3.0 parts only). Built in `packages/appsec/src/findings` and `apps/scan-runner/src/fingerprint.ts`:

- **Issue key:** lineage + rule + file (as first seen) + fingerprint: `SHA-256("gitlib-issue-v1", ["code", lineage,
  rule, file, fingerprint])`, the parts kept as `{scanner, rule, file, anchor}`. The scanner is data, not part of the
  key.
- **The fingerprint** is made by the scan runner from the clean copy of the commit, since Opengrep's own includes the
  file's path. `lines hash = SHA-256("gitlib-lines-v1\n" + the finding's whole lines, start to end, with every
  whitespace character removed)`, then `fingerprint = SHA-256("gitlib-fingerprint-v1\n" + lines hash + "\n" + n)`,
  where n counts the earlier findings (in line and column order) of the same rule with the same lines hash in the same
  file. No line numbers, no path and no rule: a finding that moves, is reindented or reflowed, or whose file is renamed
  keeps it; two identical matches in one file differ by n. Two rules matching the same lines share a fingerprint and
  are told apart by the rule in the key. Checked with the real Opengrep 2.1.0 on a commit that moved a file and added
  lines above the findings: every fingerprint stayed the same.
- **Renames** are git's (`diff-tree -r -z --find-renames`, run by the runner through a scratch repository with none of
  the repository's config) between the copy's previous code scan and this one. An occurrence whose file is a rename
  target is taken by an issue (or a linked occurrence) at the rename's source.
- **Rule aliases** join rule ids within one scanner: an occurrence of rule B is taken by an issue keyed by rule A when
  an alias joins them, recorded by a scan (a stable id shared across rules versions) or by you.
- **Occurrence key:** `SHA-256("gitlib-occurrence-v1", ["code", lineage, set, position])`, content-keyed like
  dependency occurrences.
- **Secrets stay out:** rules about hard-coded secrets (CWE-798, CWE-259, CWE-321) are left out of the image and
  dropped by the runner if one slips through, so no secret's surrounding lines go into a fingerprint.

## As built (infrastructure issues and base images: E10)

Decided by the owner on 2026-12-17, with the scanner (Trivy by digest, offline, plus gitlib's own Compose rules):

- **Infrastructure issue key:** lineage + file (as first seen) + check + resource: `SHA-256("gitlib-issue-v1",
  ["infrastructure", lineage, file, rule, anchor])`. The anchor is the resource the scanner names (Trivy's
  `CauseMetadata.Resource`, a Terraform resource such as `aws_s3_bucket.logs`; the Compose service a gitlib rule
  matched in), else `lines:` + the fingerprint of the flagged lines (as for code), else "" (a check about the whole
  file, such as a Dockerfile with no `USER`). Renames and rule aliases are followed as for code.
- **Kubernetes manifests** have no resource from Trivy (0.77.0 leaves `Resource` empty for them), so their checks are
  anchored to the container's lines: a change inside the container's block (a new image tag) makes a new issue.
- **Base images:** a vulnerability in a base image is a dependency issue keyed by lineage + `<Dockerfile> FROM <image
  without tag or digest>` (the manifest) + package + first advisory, so moving to a newer tag of the same image keeps
  the issue while the package stays vulnerable. Image names are normalised as Docker does (`node` is
  `docker.io/library/node`).
- **An image is identified by its platform manifest digest** (`sha256:…`), as OCI does: one SBOM per digest
  (`image_sboms`). Which digest a tag means is a recorded, dated fact (`image_resolutions`).
