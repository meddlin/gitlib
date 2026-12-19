# Gitlib

## Overview

Gitlib is a local-first tool for managing Git repositories stored under `~/git`.
It scans your local repos, tracks detected technologies, and lets you store notes
for each project without depending on GitHub. Why run it next to GitHub, GitLab or another forge:
[`docs/why-gitlib.md`](docs/why-gitlib.md).

On first run, Gitlib bootstraps its local app data in `~/.git-library/`.

## Quick Standup

Use these commands to quickly get the project running locally after you've cloned it. You may need
to update values in `.env` after this.

```
cp .env.example .env
docker compose up -d --build
```

## Project Layout

Gitlib is an npm-workspaces monorepo written entirely in TypeScript:

```text
apps/
  cli/    gitlib       – the `gitlib` command and the Ink-based terminal UI
  web/    @gitlib/web  – TanStack Start web app (Tailwind + shadcn/ui)
packages/
  core/   @gitlib/core   – discovery, tech scanning, SQLite store, config, remotes (UI-agnostic)
  appsec/ @gitlib/appsec – application security, behind its own switch (see below)
```

Apps are deployable entry points; packages are libraries they share. `@gitlib/core` has no
terminal or browser dependencies, so the CLI and the web app both build on it. Its data types
are plain camelCase objects. `@gitlib/appsec` may depend on `@gitlib/core`, never the reverse; a test fails if
anything in core imports it.

## Run the App

Requires Node.js 24 or newer (the store uses the built-in `node:sqlite` module).

```bash
npm install
```

Run it directly from source:

```bash
npm run gitlib -- list
npm run gitlib -- tui
```

Or build it and use the `gitlib` command:

```bash
npm run build
npm link -w gitlib   # puts `gitlib` on your PATH
gitlib list
gitlib tui
```

Other scripts:

```bash
npm test             # vitest, all packages
npm run typecheck    # tsc --noEmit across the workspace
```

Operational notes:

- Linked `git worktree` checkouts (for example `.claude/worktrees/*`) are discovered but
  hidden from listings by default, because they are extra checkouts of a repo you already
  have rather than separate repos. Use `gitlib list --worktrees`, the TUI `w` key, or the
  web app's **Show worktrees** checkbox to see them. Submodules are still listed as repos.

- First run creates `~/.git-library/` for config and SQLite data (override with `GITLIB_HOME`).
- The default scan root is `~/git`.
- The SQLite schema is unchanged from the original Python version, so an existing
  `~/.git-library/gitlib.db` keeps working.

## Search

Gitlib can search repository names, paths, descriptions, notes and **README contents** with typo
tolerance, relevance ranking and highlighted snippets, powered by [Meilisearch](https://www.meilisearch.com/).
Meilisearch is optional: without it, search falls back to plain substring matching (and the web app
says so). Why Meilisearch was chosen over the alternatives is recorded in
[`docs/search-options.md`](docs/search-options.md).

Start a local server (any of these):

```bash
brew install meilisearch && meilisearch --no-analytics          # http://127.0.0.1:7700
docker run -p 7700:7700 -v "$PWD/meili_data:/meili_data" getmeili/meilisearch:latest
```

Then build the index and search:

```bash
gitlib reindex                       # index every scanned repo, including READMEs
gitlib search invoices               # ranked results with highlighted snippets
gitlib search "tomato planner" --tech TypeScript --json
```

The index is a derived copy of your data: `gitlib scan` and the web app's **Rescan** rebuild it, and
saving notes or a description updates that repo. If you ever suspect it is stale, run `gitlib reindex`.

Configure it in `~/.git-library/config.toml` (all keys optional):

```toml
[search]
enabled = true                        # false = never contact Meilisearch
host = "http://127.0.0.1:7700"
api_key = ""                          # master/search key if your server needs one
index = "gitlib_repos"
```

`GITLIB_MEILI_HOST` and `GITLIB_MEILI_API_KEY` override `host` and `api_key`. The web app's search bar
is pinned to the top of the Repositories page (press `/` to focus it).

## AI features

Every AI feature sits behind one main switch, **off by default**. With it off gitlib shows no AI anywhere: no **Ask**
button or chat panel, no Ollama section on the Settings page, no Dependabot notes, `POST /api/chat` answers 404, and
no Ollama client is created. Turn it on in any of these places; the first one that is set wins:

1. `GITLIB_AI_ENABLED=true` in the environment (`.env` in Docker). The Settings page then shows the switch locked.
2. **Settings > AI** in the web app. Saved on the server, and applied at once, without a restart.
3. `config.toml`:

   ```toml
   [ai]
   enabled = true
   ```

`gitlib ai status` says whether AI is on and which of these set it. `scripts/deploy.sh` warns when none of them is
set. The design, including the coding-agent hand-off still to come behind the same switch, is in
[`docs/ai-agent-handoff.md`](docs/ai-agent-handoff.md).

## Application security (appsec)

gitlib is growing an application security capability, behind its own switch, **off by default** and independent of
the AI switch. With it on, gitlib scans the repositories you watch for known vulnerabilities in their dependencies and
base images, for secrets committed in their history and for security flaws in their code and configuration: a
**Security** link in the top bar opens the `/security` page, and each repository's page has a **Security** tab (see
[Scanning](#scanning), [Secrets](#secrets) and [Code scanning](#code-scanning) below). With it off none of these exist
(`/security` is not found), appsec server functions answer 404, no scan is scheduled and the scan runner is sent
nothing. Turn it on in any of these places; the first one that is set wins:

1. `GITLIB_APPSEC_ENABLED=true` in the environment (`.env` in Docker). The Settings page then shows the switch locked.
2. **Settings > Application security** in the web app. Saved on the server, and applied at once, without a restart.
3. `config.toml`:

   ```toml
   [appsec]
   enabled = true
   ```

`gitlib appsec status` says whether appsec is on and which of these set it.

**Scan runner.** Scanners run in their own container, `scan-runner` (Syft makes SBOMs, OSV-Scanner matches them
against OSV's vulnerability databases, Gitleaks finds committed secrets, Opengrep scans code, Trivy scans configuration). It only starts with the `appsec` Compose profile: `COMPOSE_PROFILES=appsec` in
`.env`. With appsec on, **Settings > Application security** shows whether the web app can reach it, the scanner
versions and how many OSV databases it has downloaded. With the profile on, `scripts/deploy.sh` rebuilds the runner
with every deploy, and it warns when appsec is on but the runner isn't running. With appsec off the web app sends it
nothing. Setup and the meaning of each status: [`docs/runbook.md`](docs/runbook.md), "Appsec scan runner".

Appsec keeps its data in its own file, `appsec.db`, next to `planning.db` in the app home (`~/.git-library`, or the
`gitlib-data` volume in Docker). It is created the first time appsec needs it (the Security page, or the first
repository you watch), and it is opened only while the switch is on. Turning the switch off only hides
appsec: the file stays where it is, its data is there again when you turn appsec back on, and backups include it
either way. Appsec never changes or deletes what it has recorded; it adds new rows, so it can say what it knew at
any past time (see [`docs/appsec-time-model.md`](docs/appsec-time-model.md)). The
design is in [`docs/appsec-platform.md`](docs/appsec-platform.md), and the build plan in
[`docs/appsec-v1-plan.md`](docs/appsec-v1-plan.md).

**What appsec stores, and what it never does.** It stores the watched list, each repository's lineage, refs and
releases, one SBOM per distinct commit content and base image, every match run with the OSV database snapshot it
used, advisories as gitlib saw them, issues with where they occur (commit, file, line), and every triage statement,
merge, split, alias correction and rotation status with who made it and when. It never stores, shows, exports or logs
a secret's value or the code around it, the code a code or infrastructure finding matched, or a remote's URL. Secrets
are kept as keyed hashes, made with a key in the app home that backups include; a file whose name contains a secret is
shown as "path withheld". The runbook's "Appsec: turning it on" has the Docker steps.

**No login yet (a LAN beta).** Like the rest of gitlib, the Security pages have no login: anyone who can reach the web
app can read every finding, download every export, triage, scan and change the watched list, and, unless
`GITLIB_APPSEC_ENABLED` is set, switch appsec on or off. Keep gitlib on your LAN or VPN. The full list is in
[`docs/appsec-platform.md`](docs/appsec-platform.md), decision 7.

### Watched repositories

Appsec looks only at the repositories you add to its watched list. Add any number at once from the repository list
(the **Local** tab, **Watch for security…**), or from the CLI. The **Security** page lists them, with **Sync now** and
**Remove**.

```bash
gitlib appsec watch add <repo>...                 # paths or names, as `gitlib list` shows them
gitlib appsec watch list [--json] [--no-sync]     # rescans and follows moved repos first, unless --no-sync
gitlib appsec watch remove <repo>...              # stops watching; what was recorded is kept
gitlib appsec watch relink <old path> <new path>  # after a move gitlib could not follow
gitlib appsec releases <repo> [--json]            # releases and when each shipped
gitlib appsec ship-time <repo> <tag> <time>       # set a ship time by hand (--clear removes it)
```

With appsec off, each of these stops with "Application security is off" and how to turn it on; only
`gitlib appsec status` works. For each watched repository gitlib records
([`docs/appsec-identities.md`](docs/appsec-identities.md)):

- **Lineage:** the first commit on its default branch, following first parents. The default branch is the newest
  of the default branches the clone's remotes name (`refs/remotes/<remote>/HEAD`): the one whose tip has the other
  remotes' tips in its history. So a clone that pushes to GitLab and keeps GitHub as a mirror follows `gitlab/main`
  whenever the mirror lags. Remotes on the same commit keep the branch followed before (else origin's); remotes that
  have diverged follow origin's. With no remote default branch it is `main`, else `master`. A repository with none of
  those (a local-only repo on `trunk`), a shallow clone, or one with no commits has no lineage. It stays on the list
  marked **can't be scanned**, with the reason and the fix.
- **A warning when the scanned tip is behind:** the watched list, the repo's Security tab and `watch list` say so
  when another remote's default branch or your local `main` has commits the scanned tip lacks (a remote not fetched,
  diverged remotes, or commits not pushed yet).
- **Its local copy:** the clone gets an ID of its own that it keeps when it moves. A rescan (**Rescan** on the
  repository list, **Sync now**, or `gitlib appsec watch list`) follows a moved clone when exactly one clone has its
  lineage, the same way planning follows repos. When two clones could be the one that moved, gitlib asks: relink it.
- **Forge copies:** the GitHub and GitLab repositories its remotes name. Each is keyed by the forge's numeric
  repository ID, so a rename or transfer keeps the link; the `owner/repo` name is kept only for display. The web app
  looks them up when you add a repo, sync or rescan, with the same `GITLIB_GITHUB_TOKEN` and `GITLIB_GITLAB_*`
  settings as the rest of gitlib (a private repo needs the token). The CLI doesn't contact GitHub or GitLab, and it
  leaves what the web app found as it is. Remote URLs are never stored, because they can hold credentials.
- **Refs:** the default branch's newest commit and every tag, recorded whenever they change.
- **Releases:** one per tag, with when it shipped. That is a time you set (`gitlib appsec ship-time`), else the GitHub or
  GitLab release's time (on the forge of the remote whose default branch is scanned, else origin's), else, for a tag
  that was already there when gitlib first synced the repository, the date on the tag (an annotated tag's tagger date,
  else its commit's date), else the first time gitlib saw the tag. The last two are marked approximate. Repositories
  watched before tag dates were used get them on their next sync.

### Scanning

gitlib scans each watched repository's **default-branch tip and every tag**, always from a clean copy of the commit
(`git archive` in the scan runner), never from the working folder, so uncommitted files and build output are not in
it. It makes an **SBOM once per commit** (CycloneDX, by Syft) and matches it against OSV's advisory databases (by
OSV-Scanner, offline, against snapshots the runner keeps). A commit that already has an SBOM is not scanned again,
even from another clone of the same repository; many commits share one SBOM when their dependencies are the same.

- **When:** every 6 hours, a repository you just added within a minute, and whenever you press **Scan now** (on the
  Security page for every repository, on a repository's Security tab for that one) or run `gitlib appsec scan`. Each
  scan first syncs the watched list (follows moved clones, records new tips and tags). It scans at most 20 commits of
  one repository at a time, the tip first and then the newest tags; the rest follow on the next scan.
- **Re-matching:** about once a day, every SBOM at a current tip or tag is matched again against the newest
  databases, so an advisory published today shows up on last month's release without rescanning it.
- **Failures** are recorded and shown, not hidden: a commit the scanner failed on is tried again a day later by the
  schedule (at once by Scan now); when the runner can't be reached the scan stops and the schedule tries again in 30
  minutes. A repository that can't be scanned (no lineage, not found, or outside the folder the runner reads) is
  shown as such, with the reason.
- **One at a time:** the CLI and the web app share a lease per repository, so two scans of one repository never
  overlap; the second says who is scanning it.
- **After a scanner upgrade:** when the runner has a new Syft, Opengrep or Trivy, or new code or Compose rules, the
  next scan scans each default-branch tip again. Tags keep their scans, so release reports read as before;
  `gitlib appsec scan --rescan` or **Rescan tags** on a repository's Security tab scans them again too.

The **Security** page shows the **open issues** at the watched repositories' default-branch tips, counted by kind and
severity (see [Issues and triage](#issues-and-triage)); ecosystems the runner had no database for, listed rather than
counted as clean; and **coverage**: for each repository whether it is scanned, not scanned yet, failed or can't be
scanned, its tags scanned, and its last failure. A repository's **Security** tab shows its issues and their history,
then its default-branch tip and each tag: the SBOM (its packages, and the components that can't be matched because
they have no package URL), the vulnerable packages with their advisories, and the match run with the OSV database
snapshot it used and when. "No known vulnerabilities" appears only when the matcher checked every ecosystem and found
nothing.

```bash
gitlib appsec scan [repo] [--rescan] # scan every watched repository now (or one), then match new SBOMs
gitlib appsec results <repo> [--json] # each tip and tag: SBOM, match run, vulnerable packages
gitlib appsec rematch                # match every SBOM at a current tip or tag again now
```

In Docker these run in the `web` container (`docker compose exec web gitlib appsec scan`), which reaches the runner.

### Code scanning

The same scans also scan each commit's **code**, with [Opengrep](https://github.com/opengrep/opengrep) (LGPL-2.1) and
[GitLab's SAST rules](https://gitlab.com/gitlab-org/security-products/sast-rules), from the same clean copy, once per
commit. The rules cover JavaScript and TypeScript, Python, Go, Java, Kotlin, Scala, C#, C, Swift and Objective-C. The
runner's image carries a pinned set of them: the parts under licences that let gitlib be published and offered as a
service (MIT, Apache-2.0 and LGPL-3.0), not the ones under GitLab's paid-edition licence, the Commons Clause or the
GPL. Rules about hard-coded secrets are left out: secrets are found by secret scanning, and a code finding on a secret
would keep a hash of the code around it.

- **What is kept:** which rule matched, in which file and on which lines, the rule's description, CWE and severity
  (the rule's own: critical, high, medium, low or info), and a fingerprint the runner makes of the matched lines. Never
  the code itself: not in `appsec.db`, the pages, the CLI or the logs. To see the code, open the file at the line.
- **Which files:** Opengrep's own list of what to skip (tests, `node_modules`, build output, vendored and minified
  files, files over 1 MB). A `.semgrepignore` committed in the repository is ignored (the runner deletes it from its
  copy first), because it would replace that list and could hide any file from the scan; the scan's log says so. This
  is how secret scanning treats a committed `.gitleaks.toml`.
- **Issues:** one per rule, file and matched code. A finding that moves within its file keeps its issue (the
  fingerprint has no line numbers and ignores whitespace), and so does one whose file is renamed: each code scan is
  compared with the repository's previous one, and the files git sees as renamed in between are followed. Two
  identical matches in one file are two issues.
- **Renamed rules:** when a rules upgrade gives a rule a new id, the scan that first sees it records a **rule alias**
  (GitLab keeps a stable id for each rule), and its findings keep their issues. You can record one yourself with
  `gitlib appsec rules alias`.
- **Triage** is the same as for dependency issues (see below): suppress with an OpenVEX statement, merge, history. Code
  issues are not split.

```bash
gitlib appsec issues list <repo> --kind code           # only code issues (default: every kind)
gitlib appsec rules list [--json]                      # rule aliases, and the rules scans have reported
gitlib appsec rules alias <scanner> <rule> <old-rule> [--reason TEXT] [--withdraw]
```

### Infrastructure and base images

The same scans also check each commit's **configuration**: Dockerfiles, Kubernetes manifests, Helm charts, Terraform,
CloudFormation, Azure ARM templates and Ansible, with [Trivy](https://github.com/aquasecurity/trivy)'s built-in checks
(offline: they are the ones compiled into the pinned Trivy, and change only when it is upgraded), and **Compose files**,
with a small set of checks written for gitlib (Trivy has none for Compose): a privileged service, the Docker socket or a
sensitive host folder mounted, a host namespace shared, a dangerous capability added, seccomp or AppArmor turned off.

- **Issues:** one per file, check and resource. The resource is what the check names (a Terraform resource such as
  `aws_s3_bucket.logs`, a Compose service such as `web`); without one, the flagged lines (fingerprinted the way code
  findings are), and for a check about the whole file (a Dockerfile with no `USER`), the file. Renamed files are
  followed, as for code. Checks about secrets in configuration are left out: secret scanning finds those, and gitlib
  must not keep a hash of the lines around a secret.
- **Base images:** every image a Dockerfile's `FROM` names (not `scratch` or an earlier stage; build arguments with
  defaults are filled in) is looked up on its registry and, unless gitlib already has it, pulled by its digest and
  given an SBOM, which is matched like a commit's. Their vulnerabilities are **dependency issues** of the repository,
  under the Dockerfile and the image without its tag (`Dockerfile FROM docker.io/library/node`), so moving to a newer
  tag that still has the vulnerable package keeps the issue. A repository's Security tab lists each commit's base
  images, what they resolved to and their SBOMs.
- **Limits:** a tag is looked up at most once a day; an image digest is pulled once, ever; images over 1 GiB
  (compressed) are looked up but not pulled; at most 10 lookups per scan. Only public images from public registries,
  without a login: a private image shows as "needs a login". `GITLIB_SCAN_IMAGE_PLATFORM` (default `linux/amd64`) and
  `GITLIB_SCAN_MAX_IMAGE_MB` (default 1024) change the platform and the limit. Nothing uses the Docker socket: the
  runner talks to the registry itself.

```bash
gitlib appsec issues list <repo> --kind infrastructure   # only infrastructure issues
gitlib appsec results <repo>                             # each tip and tag, with its base images
```

### Issues and triage

What scans find is sorted into **issues**, the things you triage: dependency issues (base images' included), code issues
and infrastructure issues (see [Code scanning](#code-scanning) and [Infrastructure and base
images](#infrastructure-and-base-images)). A dependency issue is one vulnerable package in one manifest of one
repository, keyed by the first advisory found for it: the same vulnerable package in two lockfiles is two issues, each
triaged on its own, and upgrading to a version that is still vulnerable stays the same issue. An advisory reported later
under another id of the same vulnerability (its GHSA, then its CVE) joins the issue it is an alias of. Every scan and
daily re-match sorts what it found at its end; which issue each finding belongs to is recorded, so nothing is re-sorted
behind your back.

- **Open** means at a watched repository's default-branch tip and not suppressed. An issue only at tags shows as
  **only in tags**; one at none of them any more, as **no longer found**, with its history kept.
- **Age:** every issue shows how long it has been open, from when gitlib first found it. There are no SLAs in v1.0.
- **Suppress** with an [OpenVEX](https://openvex.dev) statement on the repository's Security tab: **not affected**
  (with a justification, such as "vulnerable code not in execute path", or your reason) or **fixed** close the issue;
  **affected** (with what is being done) and **under investigation** leave it open with your note. A statement covers
  every copy of the repository (every clone and fork of its history) unless you make it for one clone only, which then
  takes precedence there. It can start earlier than when you enter it (shown as **backdated**) and can expire.
  **Unsuppress** withdraws it.
- **Merge** an issue into another of the same repository to triage them as one (the other's statement covers both),
  and **unmerge** it later. **Split** an advisory off an issue when it was put there but is a different flaw.
- **Correct aliases** when the advisory feed joins two advisories that are different vulnerabilities, or misses that
  two are the same. Corrections apply everywhere, ahead of the feed.
- **Dependabot:** an open Dependabot pull request for an issue's package shows as **fix in progress**, from Dependabot
  watch's last check (so the repository must be on Dependabot watch, and its GitHub copy known to appsec).
- **History:** each issue shows who did what, when and why, and each repository's tab has its triage history. With no
  login yet, "who" is the client: someone in the web app (`user:web`) or using the CLI (`user:cli`). Nothing is
  changed or deleted: a new statement replaces the old one in force, and the old one stays in the history.

```bash
gitlib appsec issues list <repo> [--all] [--json] [--kind K]  # open and suppressed issues, with age (--all: tags only, gone)
gitlib appsec issues show <issue> [--json]            # one issue: where it is, statements in force, history
gitlib appsec issues suppress <issue> [--status not_affected|affected|fixed|under_investigation]
                              [--justification J] [--reason TEXT] [--from TIME] [--until TIME] [--only <repo>]
gitlib appsec issues unsuppress <issue> [--only <repo>] [--reason TEXT]
gitlib appsec issues merge <issue> <into> [--reason TEXT]
gitlib appsec issues unmerge <issue> [--reason TEXT]
gitlib appsec issues split <issue> <advisory> [--reason TEXT]
gitlib appsec issues sync                             # sort findings into issues now (scans do this anyway)
gitlib appsec aliases same|different|withdraw <advisory> <advisory> [--reason TEXT]
```

An issue is named by the first 12 characters of its id, as the pages and `issues list` show it; any unique prefix of
6 or more works.

### Secrets

Each scan also looks for **secrets committed** in a watched repository's history, with
[Gitleaks](https://github.com/gitleaks/gitleaks) in the scan runner: the whole history behind the default-branch tip
and every tag the first time, then only the commits added since. gitlib **never stores or shows a secret's value, or
the code around it**: the runner hashes each secret with a key of gitlib's (HMAC-SHA256) and sends back only the hash
and where the secret is (commit, file, line, and the Gitleaks rule that found it). A file whose own name contains the
secret is shown as "path withheld".

- **One issue per secret,** across every repository: the same token committed in two files of one repository and in a
  third repository is one secret to rotate, with three places. A secret stays in the history once committed, so it is
  open until you set its **rotation status**: **not rotated** (until someone looks at it), **rotation in progress**,
  **rotated** or **not a secret** (a test value, a placeholder; give the reason). Rotated and not a secret close it.
  You can say when it happened (earlier than now shows as backdated). Every change is in the secret's history, with who
  made it and when.
- **Where:** the **Security** page lists the secrets not rotated yet (and counts them in **Open issues**), each with the
  repositories it was committed in; a repository's **Security** tab lists the secrets in its history, with its own
  places first, whether its history has been scanned and when, and the rotated ones.
- **What a commit cannot do:** a `gitleaks:allow` comment, a `.gitleaks.toml` or a `.gitleaksignore` committed in the
  repository hides nothing, and nothing in the repository's git config runs. Triage happens in gitlib.
- **The hashing key** is a file in the app home, `appsec-key/secret-hash.key`, made the first time gitlib scans for
  secrets. Backups include it. If it goes missing after secrets were found, secret scans stop (the pages say so)
  until you restore it from a backup, because a new key would turn every secret found from then on into a new issue;
  `gitlib appsec secret-key --new` starts a new key on purpose. See [`docs/runbook.md`](docs/runbook.md), "Secret
  scanning".

```bash
gitlib appsec issues list <repo> [--all] [--json]   # also lists the repository's secrets (--all: rotated ones too)
gitlib appsec issues show <issue> [--json]           # a secret: every place it was committed, its rotation history
gitlib appsec issues rotation <issue> not_rotated|in_progress|rotated|not_a_secret [--reason TEXT] [--at TIME]
gitlib appsec secret-key [--json]                    # the key's id, and which key recorded secrets were hashed with
gitlib appsec secret-key --new                       # start a key when it is missing (secrets become new issues)
```

### CVE search

**Security > CVE search** (`/security/cve`) answers "which of my repositories, at which commits, include a package
affected by this vulnerability, and since when?". Type any id of the vulnerability: its CVE, a GitHub advisory
(`GHSA-…`), or an ecosystem's own id (`PYSEC-…`, `GO-…`, `RUSTSEC-…`), in any case. The page shows the vulnerability
once, by its CVE when it has one, then each watched repository that has it: the scanned commits and the refs that
point at them (the default-branch tip and tags, and earlier scanned tips no ref points at now), whether the tip still
has it, and **since when**. A repository whose tip and tags were all scanned and matched without it is listed as not
affected; a commit that was not scanned, not matched yet, or matched without a database for the vulnerability's
ecosystem is listed as **not checked**, never as not affected.

A commit's **base images** count as part of it: a package in the image a Dockerfile's `FROM` names (`openssl` in
`node:24-slim`, say) is listed under that commit with the image and the Dockerfile. A commit whose base image has no
SBOM (not looked up yet, over the size limit, or its registry failed) or no match is **not checked**, with the image
named. "Since when" is only worked out for the repository's own manifests.

**Since when** is the commit on the default branch where the affected version arrived in the manifest the SBOM found
it in (`package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, `requirements*.txt`, `poetry.lock`, `uv.lock`,
`Pipfile.lock`, `Cargo.lock`, `go.mod`, `go.sum`, `Gemfile.lock`, `composer.lock`, or an installed `package.json`),
shown with its date. gitlib reads it from the clone's git history (never the working folder), walking back the default
branch's first-parent line from the newest affected commit until the manifest no longer lists that version, at most
20,000 commits and 300 versions of the manifest; past that it says "at or before" the oldest commit it looked at. A
version merged in from a branch arrived with the merge. For other manifests (`pom.xml`, a binary) it says since when
is unknown.

gitlib only holds advisories that affected a scanned commit, so an id no match run reported says so: nothing scanned
is known to have it.

### Release reports

**Security > Release reports** (`/security/releases`, and a link on each repository's Security tab) answers "for this
release, what did we know when it shipped, and what do we know now?". A release is a tag of a watched repository, with
the ship time described under [Watched repositories](#watched-repositories); an approximate one (the date on the tag, or
when gitlib first saw it) is labelled, with the command that sets the real time. A release dated by its tag shipped
before gitlib was watching, so "what gitlib knew" reads "not scanned by ship time" for it. The report on the commit the tag pointed at when it
shipped has four parts:

- **What gitlib knew at ship time:** the commit's SBOM, its match run and the advisories, as gitlib had recorded them
  by the ship time. With nothing recorded by then it says **not scanned by ship time**, not "nothing found".
- **Publicly known at ship time:** today's advisories for the commit, kept by their own published date. It is
  reconstructed from the newest version of each advisory gitlib holds, and labelled so.
- **Known now:** the commit's newest match run.

Each part includes the commit's **base images**, read as of the same time: each image's state and vulnerable packages
are listed under the commit's own, a part is vulnerable when the commit or an image is, and a clean commit with an
image that has no SBOM reads "none found in what was checked". "Learned since shipping" names the image a package is
in.
- **Learned since shipping:** what is known now that gitlib did not know then, each marked **public at ship time**
  (already published, not matched yet) or **published after shipping**, and anything no longer reported.

```bash
gitlib appsec cve <id> [--json] [--as-of <time>]     # who has it, where, since when; --as-of: as gitlib knew it then
gitlib appsec release-report <repo> <tag> [--json]   # the four views of a release
```

### SBOMs, releases compared, and exports

Each scanned commit on a repository's **Security** tab shows its SBOM (**Show packages**: the packages, the
components that can't be matched, and the repository's own), and each base image its Dockerfiles name shows that
image's SBOM the same way. Both download as **CycloneDX** (the document Syft made, as gitlib stored it, with
`metadata.component` naming the commit or image you asked for) or **SPDX 2.3** (JSON, made from the same components).

**Compare releases**, on the same tab, shows what changed between two tags (or a tag and the tip): packages added,
removed and changed version, per manifest; base images added, removed or moved to another tag or digest; and the
issues **fixed** (at the first, not the second) and **introduced**, as gitlib knows them now (each commit's newest
match run and scans). A kind of issue is only compared when both commits were scanned for it. Secrets are not
compared: they are found in history, not in one commit's files.

Each repository's tab, and the Security page for every watched repository, has downloads of its issues as **SARIF
2.1.0** (for code-scanning tools), **JSON** (gitlib's own format, every field) and **CSV** (one row per issue), and of
its triage as **OpenVEX 0.2.0** (the statements in force on dependency issues). Every export reflects what gitlib has
recorded. **Secrets never leave in an export:** a secret issue exports as its id (a hash), the places it was committed
(commit, file, line) and its rotation status, never its value or the code around it; and every string of every
export is checked against the secrets gitlib has found before it is sent, so a file or package named after a secret
is withheld.

```bash
gitlib appsec sbom <repo> [<tag>|tip|<commit>] [--image <digest>] [--json]   # a commit's SBOM, or a base image's
gitlib appsec sbom-diff <repo> <from> <to> [--json]                         # packages, images, issues fixed and introduced
gitlib appsec export sbom <repo> [<ref>] [--format cyclonedx|spdx] [--image <digest>] [-o <file>]
gitlib appsec export findings [<repo>] [--format sarif|json|csv] [-o <file>] # every watched repository when left out
gitlib appsec export vex [<repo>] [--as-of <time>] [-o <file>]              # --as-of: statements in force then, as recorded by then
```

## Chat

With AI on (see [AI features](#ai-features)), the **Ask** button in the web app's top bar slides out a chat panel on
the right. It answers questions about your
repositories with a model on an [Ollama](https://ollama.com/) server, which can be another machine on your network;
nothing is sent anywhere else. Ollama is optional: without it the panel says it cannot reach the server and nothing
else changes. How the options were weighed is in [`docs/ollama-integration.md`](docs/ollama-integration.md).

- The model sees a capped list of every repository (name, path, technologies, description, favorites) and, on a
  repository's page, that repository's notes and the start of its README. It cannot browse files, run commands or
  search, so it answers only from what gitlib knows and says so when it does not know.
- Replies stream in as they are written. **Stop** cancels the request on the Ollama server too.
- The conversation lives in the browser tab and survives moving between pages, not a reload. The model is picked from
  the panel's list of what the server has installed, and the choice is remembered in that browser.
- Replies are shown as Markdown without images: text a model writes can be shaped by a hostile README, and an image
  address can carry data out.
- Long conversations are cut to fit the context window (oldest turns first) before they are sent, because Ollama
  would otherwise drop text without saying so.

Set it in `~/.git-library/config.toml` (all keys optional):

```toml
[ollama]
enabled = true                        # false = never contact Ollama; only used while [ai] enabled = true
host = "http://127.0.0.1:11434"
model = ""                            # blank = the first installed model
num_ctx = 8192                        # context window, in tokens, sent with every request
```

`GITLIB_OLLAMA_HOST`, `GITLIB_OLLAMA_MODEL` and `GITLIB_OLLAMA_NUM_CTX` override them. In Docker, `localhost` is the
container itself, so set `GITLIB_OLLAMA_HOST` in `.env` to the Ollama machine's address, and on that machine start
Ollama with `OLLAMA_HOST=0.0.0.0:11434` so it listens beyond loopback. Ollama has no login of its own and the web app
has none either, so keep both off the internet. On a 12 GB graphics card an 8B-class model with `num_ctx = 8192` is a
reasonable start; check with `ollama ps` on that machine that the model is fully on the GPU.

## Dependabot watch

`gitlib dependabot check` reports which open [Dependabot](https://docs.github.com/code-security/dependabot) pull
requests on your **starred** repositories can be merged and which need work. "Starred" is the Star toggle in gitlib
(`repo_favorites`, or `remote_favorites` for a repo starred on GitHub without a clone), not GitHub stars, and only favorites on github.com can be watched; the report says
how many were skipped and why. Nothing is ever written to GitHub, and the verdict comes only from fields GitHub
returns (never from the PR text, which quotes third-party release notes). The research and the reasoning behind it
are in [`docs/dependabot-watch.md`](docs/dependabot-watch.md).

```bash
export GITLIB_GITHUB_TOKEN=...      # or GITHUB_TOKEN; GitHub's GraphQL API does not answer without one
gitlib dependabot check             # asks GitHub, saves the result, prints it grouped by bucket
gitlib dependabot check --json      # the same, machine-readable
gitlib dependabot check --no-save   # print only; nothing is stored and no lock is taken
gitlib dependabot show [--json]     # the newest saved check, without contacting GitHub
gitlib dependabot dismiss meddlin/gitlib#41 [--until 2026-12-01]   # put a PR aside
gitlib dependabot restore meddlin/gitlib#41
```

| Bucket | Meaning |
| --- | --- |
| **Ready** | Not a draft, mergeable, up to date, checks passing, no review blocking it, a patch or minor update. Merge it from its page. |
| **Review first** | Nothing is broken, but look first: a major bump, an update type the commit message does not state, a `security` label, a review that is required, extra commits on the branch, or **CI unknown** (below). |
| **Needs work** | Merge conflicts, behind the base branch, changes requested, or failing checks. Suggests `@dependabot rebase` or `@dependabot recreate` where they apply. |
| **Waiting** | Checks still running, a draft, or GitHub still calculating mergeability (`UNKNOWN`, which is transient; run the check again). |

The report only ever *suggests* comments for you to post; `@dependabot merge` and its siblings stopped working on
2026-01-27 and are never suggested. It asks GitHub once per owner (one GraphQL search for the owner's open Dependabot
PRs, plus one small lookup that tells which watched repositories your token cannot see at all), so a check costs a
few points of the 5,000 an hour; the report prints the actual cost. Anything it could not check is listed under
`NOT CHECKED` or `INCOMPLETE` rather than left out, and the command exits with status 1 if a whole owner failed.

**In the web app.** The **Dependabot** page (`/dependabot`) lists the newest saved check by bucket with each PR's
reasons and suggested comments, **Snooze** (a week) and **Dismiss** (until it closes) buttons, a **Put aside** list
with **Restore**, and a **Check now** button that takes the same lock as the CLI. It reads the database, never GitHub,
until you press the button; if another check is running (the CLI) it says so and picks up the result. Without a token
the page still shows the last saved check and explains what to set. The badge on the **Dependabot** link counts the
PRs that need a person (ready, review first, needs work; not those waiting on checks) and refreshes every minute.

**Schedule.** The **Schedule** panel on the Dependabot page turns on automatic checks on the days and at the time
you choose (server time; the page shows the zone, and in Docker it is UTC unless you set `TZ` in `.env`). The schedule is stored in `planning.db` because it is your choice,
not derived data. It runs inside the web server, which starts it at boot (the production server calls
`POST /api/dependabot/start` once it is listening; the dev server starts it with the first page), looks at the clock
every minute and starts a check when the latest slot is newer than the last saved check. That is also the catch-up:
a restart after a missed slot runs it at once, but turning the schedule on at 14:00 does not owe you 08:00. A check
that could not ask some owner is retried every 30 minutes for six hours; one that threw (a rejected token, GitHub
down) waits 30 minutes and shows its error under the panel. A check started any other way (the button, the CLI)
counts for the slot, and they all share the lock, so a host cron job running `gitlib dependabot check` and the
schedule can coexist. The schedule only runs while the server is up, so on a laptop that sleeps use a host scheduler
instead (see the research note's scheduling table) and leave this off.

**Notes from the local model.** If AI is on and Ollama is configured (see [AI features](#ai-features) and
[Chat](#chat)), the web server also writes a short
plain-language note under each PR that needs a person (*needs work* and *review first*; not *ready* or *waiting*):
what the update is, what its release notes say about breaking changes, what to look at first. The model is shown the
verdict's facts, the title, the failed check names and a markup-stripped, 4,000-character slice of the PR description
(fetched when needed and never stored), with the rules fixed in code and the description marked as untrusted data;
the reply is capped at 220 tokens. **The verdict never reads the note**, which is stored separately with the model's
name and shown under a label saying so, through the same image-free renderer as chat. Notes are written one PR at a
time on a single shared model lane, **behind chat**: sending a chat message stops the note being written, which is
simply written again afterwards. A note is rewritten only when the facts it came from change, and deleted when its PR
leaves the list. With Ollama off or unreachable nothing else changes; the page says why notes are paused. With AI
off no note is written and none is shown, not even ones saved earlier.

**Saved runs.** Each check is stored in `gitlib.db` (`dependabot_runs`, `dependabot_findings`; the newest 60 runs
are kept) so the findings can be read offline and compared over time; they are derived from GitHub and can be fetched
again. If one owner cannot be asked (network, rate limit), the last findings for its repositories are kept, marked
`last seen <time>`, and the run is flagged `NOT CHECKED`, so a blip does not empty the list. A lock row in the same
database stops two checks (this command, the web page, a schedule) from running at once; it lapses after 15 minutes
if the holder crashed. **Putting a PR aside** is your decision, not derived data, so it is stored in `planning.db`
(and covered by `gitlib backup`): `dismiss` hides it until it closes or until the date you give, and reports leave it
out while counting it under `Put aside`.

**CI unknown.** A PR whose check results GitHub did not return is shown as `CI unknown` with the reason, filed under
*Review first*, and never as ready. GitHub's token guide lists the Checks API among the things fine-grained tokens
cannot do, and whether GraphQL `statusCheckRollup` works with one is undocumented, so with a fine-grained token you
may see `CI unknown` on every PR. [`docs/dependabot-watch.md`](docs/dependabot-watch.md#verify-with-your-own-token)
has the commands that settle it.

## GitHub usage

`/github-usage` in the web app (linked from **Settings**) shows how much of your personal GitHub account's Actions
storage is in use, and where. It is a page of its own, without gitlib's nav bar, because it is about the account
rather than about your repositories; GitHub only, since a self-hosted GitLab has no such quota.

On a personal account, Actions artifacts in every private repository you own share one storage pool with GitHub
Packages (500 MB on Free, 1 GB on Pro). When it fills, every workflow that uploads an artifact fails with
`Artifact storage quota has been hit`, whichever repository used the space. The page lists:

- **Shared storage**: artifacts stored right now in private repositories, against the plan. Public repositories'
  artifacts are free and are shown apart.
- **This month, as GitHub bills it**: the GB-hours GitHub has billed for artifact storage since the 1st, against
  the plan's allowance for the whole month (0.5 GB × the month's hours on Free). GitHub charges storage by the hour,
  so a month can use up its allowance even after the space is freed.
- **Billed by GitHub**: this month's billing report (minutes, storage and the rest).
- **By repository**: artifacts (biggest first, with when each expires and a link to the run where GitHub lets you
  delete it) and Actions caches, which have their own 10 GB per repository and do not count toward the pool.

It needs `GITLIB_GITHUB_TOKEN` and makes a few hundred requests per scan (two or more per repository you own). The
billing sections also need the classic token's `user` scope (or **Plan: read** on a fine-grained token); without it
the page says so and shows the rest. The last scan is kept in the web server's memory only; **Scan now** refreshes
it. GitHub updates its own storage figures 6–12 hours after artifacts are added or deleted.

## Planning

The web app's **Planning** page (`/planning`) is a place to file and track work against any
repository gitlib has scanned. Issues are **gitlib's own**: they are stored in gitlib and are never
read from, copied from or sent to GitHub or GitLab (the repo page's **Issues** and **Pull requests**
tabs are separate and stay read-only GitHub views).

- **New issue** files one against any repo (title, optional Markdown description). Issues are numbered
  per repo, so they read as `name#3`, where `name` is the repo's short name (below). Open an issue to edit
  it, close it, or reopen it. The list filters by state and repo, and the filters live in the URL
  (`?state=closed&repo=…`).
- Descriptions are rendered as Markdown. Raw HTML is cut down to a safe subset (see the README rendering
  note in [Web App](#web-app)) and only `http(s)` links are made live.

#### Repos in planning

The first time an issue or project uses a repo, planning gives it a permanent id and a **short name** (its folder
name, or its whole path if another repo already has that name). Issues and projects point at the id, not at the
folder, so they follow the repo when it moves:

- After each scan, a repo that has gone from where planning expects it is looked for elsewhere by its **root
  commit**: the first commit you reach by following first parents back from its default branch (the newest default
  branch its remotes name, otherwise `main`, otherwise `master`). The branch you have checked out doesn't change it, and neither does
  merging in an unrelated history. If exactly one other repo has that root commit, planning follows it there on its
  own. Forks and second clones share a root commit, so when more than one repo could be the one that moved, nothing
  changes until you say which.
- Planning can't follow a repo whose root commit it doesn't know: a shallow clone (until you fetch its full
  history), a repo with no default branch it recognizes, or a repo with no commits yet. Relink those by hand.
- Older versions of gitlib picked the root commit differently. Upgrading recomputes each repo's root commit the next
  time a scan finds the repo. A repo that had already moved is followed only when nothing else could be it.
  Otherwise it waits for you to relink it.
- A repo planning cannot find keeps all its issues and project memberships; they are labelled "repository not
  found" until you relink it. New issues can only be filed against repos gitlib currently sees.

The **Repos** button on the Planning page opens **Repos in planning** (`/planning/repos`), which lists every repo
planning uses with its short name, the path it was last found at, its issue counts, and whether the last scan found
it ("Not found") or it is archived. From there you can **Rename** a repo, **Relink** one that was not found to a
scanned repo (the picker offers scanned repos that are not linked worktrees and that no other planning repo holds),
and **Archive** or **Restore** it. The same actions are available from the command line:

```bash
gitlib planning repos                     # every repo planning uses, and any it cannot find
gitlib planning relink <name> <new path>  # follow a move by hand
gitlib planning rename <name> <new name>  # change the short name issues are shown under
gitlib planning archive <name>            # put a repo away; its issues are kept but hidden
gitlib planning restore <name>            # bring it and its issues back
```

#### Archiving

Planning never deletes issues on your behalf. Instead of deleting repos, projects or milestones, you **archive**
them. Archiving puts something away, and **Restore** brings it back exactly as it was:

- **An archived repo** keeps its issues and project memberships. Its issues leave the Planning list and board (the
  project page and the repo page still show them, marked "repo archived"). It takes no new issues or projects, and
  gitlib stops following it when it moves. Archive and restore repos on the Repos in planning page or with the
  commands above.
- **An archived project** moves to the "Archived" section of the Projects page. Its issues leave the Planning list
  and board, and nothing new can be added to it: no repos, issues or milestones. Use **Archive** and **Restore** on
  the project page.
- **An archived milestone or epic** moves under the cards. Its issues keep it, but no other issue can join it.
- **Taking a repo out of a project** archives the membership rather than deleting it. The repo is listed under
  "Removed" on the project page, its issues stay filed under the project, and **Add back** restores it.

Deleting a project, milestone or epic is still possible, and still only unlinks its issues, but archiving is the
normal way to put finished work away.

### Projects

The **Projects** page (`/projects`) groups repositories and gitlib issues under a name, so one project can span
several repos. Each project in the list shows a bar of its issues by board status and the milestone to look at next.
A project page opens with a **Status** card: how many of its issues are closed, how many sit in each board column
(to do, in progress, in review, done), and the next milestone, the first unfinished one by due date, flagged when
overdue. **New issue** at the top files an issue straight into the project, optionally into one of its milestones,
against one of the project's repos or any other (which then joins the project); **New milestone** adds a milestone.
A project page has two parts that are kept apart on purpose:

- **Repositories** and **Gitlib issues** are gitlib's own data, stored in `planning.db`. You can add, remove and
  edit them, and nothing in them is ever sent to GitHub. **Add repositories** opens a searchable list with a
  checkbox per repo, so several can be added at once: local clones, and repos that GitHub or GitLab list for your
  account but that you have not cloned (these need `GITLIB_GITHUB_TOKEN` / `GITLIB_GITLAB_TOKEN`, as on the
  Repositories page). A repo added without a clone is kept by its host name (`owner/repo`); once you clone it, its
  row links to the clone. Hosted GitHub repos also appear in the **GitHub** tab. Putting an issue in a project
  also adds the issue's repo to the project if it is not there yet (or adds it back, if it was taken out), so a
  project always holds the repos of the issues filed under it; taking the issue out again leaves the repo in. An
  issue of an archived repo cannot join a project that does not already hold that repo.
- **Milestones** are goals within a project, each with a title, an optional due date and an optional Markdown
  description. They show as cards at the top of the project page, each with its status, its due date and how many
  of its issues are closed. Like an epic's, a milestone's status comes from its issues: not started while none has
  begun, done once every one is, in progress in between, and "No issues" when it has none. Pick an issue's milestone from its row on the project page or from the issue's own page; the
  project page groups its issues by milestone and shows how many of each are closed. An issue can only be in a
  milestone of its own project, so moving it to another project (or out of its project) takes it out of its
  milestone, and deleting a milestone leaves its issues in the project. A due date is a calendar day with no time
  zone, and a milestone is flagged overdue only while it still has open (or no) issues after that day. Deleting a
  project deletes its milestones.
- **Epics** (the project page's **Epics** tab) are bodies of work, such as a feature: what is being built, where a
  milestone is when it is due. An epic has a title and an optional Markdown description, and its issues can come
  from any of the project's repos. Epics and milestones are independent, so an issue can be in one of each; pick an
  issue's epic from its row on the project page or from the issue's own page. An epic's status (not started, in
  progress, done) and its closed count come from its issues. As with milestones, an issue can only be in an epic of
  its own project, moving it to another project takes it out of its epic, deleting an epic leaves its issues in the
  project, and deleting a project deletes its epics.
- **On GitHub** is a read-only preview: for each repo in the project that has a GitHub remote it shows the open
  pull requests, open issues and the latest commits on the default branch. Every row links out to GitHub and is
  named `owner/repo#12`, so it cannot be mistaken for a gitlib issue (`name#3`). Gitlib never writes to GitHub
  here, never saves what it reads, and never reads it back into planning: the only copy is an in-memory cache that
  lasts about five minutes (the **Refresh** button skips it) and is gone when the server restarts. A repo with no
  GitHub remote, or one GitHub cannot show (not found, rate limited), is reported on its own line. Set
  `GITHUB_TOKEN` to read private repos and avoid the 60-requests-an-hour limit for anonymous use.

Planning data lives in its own file, `~/.git-library/planning.db`, not in `gitlib.db`. `gitlib.db` is
rebuilt by rescanning and its tables are shared with the original Python version; planning data cannot
be rebuilt, so it has its own versioned schema (append-only migrations tracked in `PRAGMA
user_version`; a database written by a newer gitlib is refused rather than opened). Snapshot it with:

```bash
gitlib planning backup                    # ~/.git-library/backups/planning-<timestamp>.db
gitlib planning backup /path/to/copy.db   # refuses to overwrite an existing file
```

`gitlib backup` covers the planning database together with everything else; see
[Backup and restore](#backup-and-restore). In Docker, `planning.db` sits in the `gitlib-data` volume with the
rest of gitlib's data.

## Web App

`apps/web/` is a [TanStack Start](https://tanstack.com/start) app that reads the same
`~/.git-library` data as the CLI (via `@gitlib/core`, on the server only):

```bash
npm run web          # dev server at http://localhost:4000
npm run build -w @gitlib/web && npm run preview -w @gitlib/web   # production build
```

- The **Repositories** page has four tabs over one list: **Combined** (the default), **Local**, **GitHub**
  and **GitLab**. Combined joins each local clone with the GitHub and GitLab repos its remotes point at, so
  one row shows where a project lives (clone, GitHub, GitLab) and which of those it is missing; clones of the
  same remote collapse into one row. GitHub lists every repo the token's user owns, collaborates on or reaches
  through an organization (`GITLIB_GITHUB_TOKEN`; the token needs read access to repositories). GitLab lists
  the projects the user is a member of with `GITLIB_GITLAB_TOKEN` (a personal access token with `read_api`),
  or only a user's public projects with just `GITLIB_GITLAB_USERNAME`; set `GITLIB_GITLAB_URL` for a
  self-hosted instance. Each host's list is stored in the local database (`remote_repo_listings` table), so
  the page reads it at once, survives restarts, and never calls GitHub or GitLab per view. The server checks
  it in the background when it is missing or older than `GITLIB_REPO_REFRESH_HOURS` (default 6, `0` = only
  on the button); a check sends each page's ETag, and a host that answers *Not Modified* costs no GitHub
  quota and downloads nothing. **Refresh** fetches both complete lists now. If a check fails (a revoked
  token, a rate limit) the stored list stays on screen with the error noted, and automatic retries pause for
  half an hour. A host that isn't configured is noted on the page and the rest still works, and clones link
  to GitHub or GitLab from their remotes either way. The **Local** tab is the full table (favorites, descriptions, issue
  counts, community scores, preview pane); the other tabs list repos with links out, and clones open their
  detail page. The tab is kept in the URL (`?source=`). Every row has a star, so a repo that is only on GitHub
  or GitLab can be a favorite without being cloned (stored in the `remote_favorites` table, and also on the
  repo's own page). A cloned repo uses the same star as the Local tab, and cloning a starred repo carries the
  star over to the clone. Starred rows are listed first. Dependabot checks (below) also watch repos starred on
  GitHub without a clone; ones starred only on GitLab are reported as skipped.
- Each repo has a detail page (click its name) with Overview, **Issues** and **Pull requests** tabs; the
  last two list open GitHub items and say so in a banner. Public repos work as-is; set
  `GITLIB_GITHUB_TOKEN` (or `GITHUB_TOKEN`) for private repos and a higher rate limit. The web server
  reads it from the environment or from `.env.local` / `.env` in `apps/web/` or the repo root (both
  gitignored); `apps/web/.env.example` shows the format.
- A repo's `README.md` is shown rendered on its Overview tab and in the preview pane. READMEs are untrusted
  text, so raw HTML is allowed only as a safe subset: centered blocks (`align`), `<img>` (with `width` and
  `height`), `<details>`, tables, `<kbd>` and the like. Scripts, styles, event handlers, frames, forms and
  inline SVG are removed, and only absolute `http(s)` links and images are live. A relative image
  (`![](docs/logo.png)`, or an `<img src="docs/logo.png">`) is read from that repo's folder through
  `/api/repo-asset`, which serves only image files (PNG, JPEG, GIF, WebP, AVIF, BMP, ICO, SVG, up to
  10 MB) that really are inside a repo gitlib has scanned: `..` and symlinks that leave the repo are
  refused, and so is anything under `.git`. Relative links to other files are shown as plain text.
- The repo table's **Community** column and each repo's **Community** tab show GitHub's
  [community profile](https://docs.github.com/rest/metrics/community) score. The column gives the
  percentage plus one square per recommended item (description, README, license, code of conduct,
  contributing guide, issue and pull request templates), hollow when missing; hover for the names, click
  through to the tab for what each item is for. It is sortable (lowest first). **Only favorited repositories
  are scored by default**: a repo you haven't favorited probably isn't one you're investing in, so gitlib
  neither fetches nor shows its score (the cell is a dash, and its hover text says why). **Settings →
  Community scores** switches that to all repositories. It is saved on the server, so it applies in every
  browser and to the background refresh. Opening a repo's own page always shows its score, whatever the
  setting, since that is asking for it. Scores are stored in the
  local database (`github_community_profiles` table in `gitlib.db`), so the table shows them at once and
  works offline. They are fetched from GitHub again once a day (the server checks hourly, and a page load
  also starts a refresh when scores are older than that), or whenever you press **Refresh scores** on the
  repository list or **Refresh** on a repo's Community tab. **Rescan** does not touch them. Set
  `GITLIB_COMMUNITY_REFRESH_HOURS` to change the interval (`0` = only on the buttons). A refresh costs one
  GitHub request per repo, so without a token (60 requests an hour) it stops early and says so, leaving the
  rest of the limit for the Issues and Pull requests tabs; the oldest scores are refreshed first, so the
  next run carries on. Set `GITLIB_GITHUB_TOKEN` to refresh everything.
  Each missing item on the Community tab has an **Add to planning** button that files a gitlib
  [planning](#planning) issue for it (stored in gitlib only); once filed, the row links to that issue.
  A repository you haven't cloned can be scored without cloning it. Its page (click it in the **Combined**
  or **GitHub** tab; it must be one the token lists, so `GITLIB_GITHUB_TOKEN` is needed) has a **Community
  profile** section with the score and what's missing, so you can see how far off it is before cloning it.
  It is fetched when you open the page and stored like the others; opening it again after the refresh
  interval (or pressing **Refresh**) asks GitHub again. There is no **Add to planning** button there,
  because a planning issue belongs to a repository in your library. The tabs other than **Local** have the
  same **Community** column for every row that is on GitHub, cloned or not, with a note on how old the scores
  shown are. Starring a repo you haven't cloned (the star on its row or its page) adds it to the favorites
  that get scored, and the daily refresh then keeps its score current. Under **All repositories**, **Refresh
  scores** on those tabs also fetches every other GitHub repo in the list (one request each; it runs in the
  background and the column fills in as it goes), while the daily refresh covers clones and starred repos
  only. The **Community** switch under **Repository tabs** on the Settings page also hides the profile
  section.
- A **blue dot** beside a repo's name means the branch it has checked out is behind the remote branch it
  tracks (`origin/main` and so on): the remote has commits the clone lacks, so it needs a `git pull`. Hover
  for the branch. Gitlib asks each remote with `git ls-remote`, which only reads, so it works on the
  read-only Docker mount, and it never fetches or pulls for you. A clone that has diverged counts as behind
  (a pull still has something to bring in); one that is only ahead, up to date, on a detached HEAD, on a
  branch with no upstream, or a linked worktree shows no dot. Answers are cached for five minutes;
  **Rescan** asks again at once, so run it after pulling. The server needs its own access to each remote
  (see Troubleshooting in [the runbook](docs/runbook.md)); repos it could not reach are counted in a note
  above the table.
- The **Planning** page (`/planning`) holds gitlib's own issues, and its **Repos** page (`/planning/repos`) renames,
  relinks, archives and restores the repos they belong to; see [Planning](#planning).
- The **Dependabot** page (`/dependabot`) shows the newest saved check of your starred repositories' Dependabot PRs,
  with a **Check now** button and a count badge in the top bar; see [Dependabot watch](#dependabot-watch).
- With AI on, the **Ask** button opens a chat panel for questions about your repositories; see [Chat](#chat) and
  [AI features](#ai-features).
- Lists every git repo found under your configured scan roots (scanned on first load; use
  **Rescan** after adding repos).
- Add or edit a short **description** per repo. It is stored in the shared SQLite database
  (`repo_descriptions` table) and is searchable.
- Cards highlight each repo's detected **languages and frameworks** (colour-coded by
  language / framework / runtime / tooling). Click any badge, or one of the chips under the
  search box, to filter; filters live in the URL (`?q=…&tech=…`).
- The **Settings** page (gear icon, `/settings`) picks a colour scheme: System (follows the
  OS), Light, Dark, or one of the generated Ocean, Forest, Sunset and Orchid schemes. The
  choice is saved in the browser's `localStorage`. Palettes are defined in
  `apps/web/src/styles.css`; add a scheme there and in `apps/web/src/lib/themes.ts`.

### Phones and tablets

The web app fits phones and tablets as well as desktops; it is checked at the sizes of an iPhone 15 Pro, an iPad mini
and an iPad Pro, held either way. On a phone held upright the sections move to a tab bar along the bottom
(Repositories, Projects, Planning, and **More** for the rest), forms open as sheets from the bottom edge that stay
above the on-screen keyboard, and tables drop their less important columns rather than scroll sideways. On touch
screens buttons and fields are a little larger, and fields use 16px text so iOS does not zoom in on them.

Gitlib is also a progressive web app, so it can be installed and opened like an app, full screen with its own icon,
starting on the Projects page. To reach it from a phone the server has to listen beyond the machine it runs on
(`GITLIB_BIND`, see [Run with Docker](#run-with-docker)), and since it has no login, keep it on a network you trust.

- **iPhone and iPad:** open gitlib in Safari, tap **Share**, then **Add to Home Screen**.
- **Android and desktop Chrome or Edge:** use **Install app** in the browser's menu (or the install icon in the
  address bar).

Browsers run the service worker (`apps/web/public/sw.js`) only on `https://` addresses and on `localhost`. Served
over plain `http://` from another machine, gitlib still works in the browser and Safari still adds it to the Home
Screen, but Chrome offers only a shortcut and there is no offline page; put it behind HTTPS (an authenticating reverse
proxy, or a private network that provides certificates) for the full app. The service worker keeps the build's
fingerprinted files so the app opens faster, and shows an offline page when the server cannot be reached. It never
caches pages or data, so a project's status is always the server's current one. The manifest is
`apps/web/public/manifest.webmanifest`; the icons and how to regenerate them are described in
`apps/web/icon-src/README.md`.

## Run with Docker

`docker-compose.yml` runs the production build of the web app plus Meilisearch for search. The same file
works on a Mac with Docker Desktop and on a homelab VM; only `.env` differs.

```bash
cp .env.example .env               # optional: set GITLIB_REPOS if your repos are not in ~/git
docker compose up -d --build       # http://localhost:4000
```

The web app listens on **port 4000** (`GITLIB_PORT` to change it) and is published on `127.0.0.1` only, because it
has **no login**. On a server or homelab VM, set `GITLIB_BIND=0.0.0.0` in `.env` (then `docker compose up -d`) to
reach it from other machines on a trusted LAN, and keep it off the internet or behind an authenticating reverse
proxy. See [docs/runbook.md](docs/runbook.md#3-homelab-install) if the page still does not load.

- Your repos are bind-mounted read-write at `/home/node/git`, the default scan root for the container user, so
  **Clone locally** writes to the host and clones persist when the container stops or is recreated. The host
  directory is `~/git` unless you set `GITLIB_REPOS` in `.env` (e.g. `GITLIB_REPOS=/Volumes/work/code`); run
  `docker compose up -d` afterwards and press **Rescan**. On Linux that directory must be writable by uid 1000
  (`sudo chown 1000:1000 /srv/git`); see [docs/runbook.md](docs/runbook.md#3-homelab-install).
- Config, notes, descriptions and planning data live in the `gitlib-data` volume (`GITLIB_HOME=/data`); the
  search index lives in `meili-data` and is rebuilt automatically, so it is not backed up. Appsec's secret-hashing key
  has a small volume of its own, `appsec-key`, mounted at `/data/appsec-key` (and read-only into the scan runner); it
  is part of the app home and of backups.
- `docker compose down` keeps your data; `docker compose down -v` **deletes it**.
- The `gitlib` CLI is in the image: `docker compose exec web gitlib scan`.

### Updating a server

On the server, after each `git pull`, run the deploy script. It checks git credentials, Docker and `.env`, backs up
the data, builds the new version while the old one keeps serving, then stops the app, applies database migrations,
starts it and waits until it is healthy. Then it moves the `agent-worker` and `scan-runner` containers to the new
version too. Problems come with the fix and the path of a full log in `logs/`.

```bash
git pull && scripts/deploy.sh
scripts/deploy.sh --check                   # only the checks; changes nothing
```

Details, options and what happens when something fails: [docs/runbook.md](docs/runbook.md#6-upgrades-and-rollback).

### Backup and restore

```bash
scripts/backup.sh                           # -> backups/gitlib-backup-<timestamp>.tar.gz, safe while running
scripts/restore.sh backups/gitlib-backup-<timestamp>.tar.gz
```

A backup holds `config.toml`, `gitlib.db` (notes, descriptions, favorites), `planning.db` and, once appsec has
stored something, `appsec.db` and its secret-hashing key (`appsec-key/secret-hash.key`), with checksums. Keep backups
private: with the key, the hashes in `appsec.db` can be used to check guesses of a secret.
Archives are verified when written and again before a restore, and a restore first saves what it replaces.
Restoring a local backup into the homelab instance is the intended way to promote data between them. The full
procedure, scheduling, off-site copies, disaster recovery and troubleshooting are in
**[`docs/runbook.md`](docs/runbook.md)**, which is also the install and setup guide for a local machine and a
homelab VM.

## Current CLI Commands

These commands are implemented today:

```bash
gitlib list [--tech TAG] [--notes-only] [--worktrees] [--json]
gitlib show <repo> [--json]
gitlib scan
gitlib open code <repo>
gitlib open remote <repo>
gitlib tui
gitlib notes edit <repo>
gitlib dependabot check [--json] [--no-save]
gitlib dependabot show [--json]
gitlib dependabot dismiss <owner/repo#number> [--until DATE]
gitlib dependabot restore <owner/repo#number>
gitlib planning backup [path]
gitlib migrate
gitlib backup create [dir] [--keep N]
gitlib backup verify <archive>
gitlib backup restore <archive> [--yes]
gitlib appsec status [--json]
gitlib appsec watch add|remove|list|relink …
gitlib appsec releases <repo> | ship-time <repo> <tag> <time>
gitlib appsec scan [repo] [--rescan] | results <repo> | rematch
gitlib appsec issues list|show|suppress|unsuppress|merge|unmerge|split|rotation|sync …
gitlib appsec aliases same|different|withdraw <advisory> <other>
gitlib appsec rules list | rules alias <scanner> <rule> <old-rule>
gitlib appsec secret-key [--new]
gitlib appsec cve <id> [--as-of <time>] | release-report <repo> <tag>
gitlib appsec sbom <repo> [ref] | sbom-diff <repo> <from> <to> | export sbom|findings|vex …
```

Command summary:

- `gitlib list` lists all discovered repos.
- `gitlib list --tech TAG` filters repos by a detected technology tag.
- `gitlib list --notes-only` shows only repos with notes.
- `gitlib list --worktrees` also lists linked `git worktree` checkouts (hidden by default).
- `gitlib list --json` returns machine-readable output.
- `gitlib show <repo>` shows details for one repo.
- `gitlib scan` refreshes repo discovery and technology metadata.
- `gitlib open code <repo>` opens the repo root in a new VS Code window.
- `gitlib open remote <repo>` opens the preferred configured remote in your browser.
- `gitlib tui` launches the interactive terminal UI.
- `gitlib notes edit <repo>` opens your configured editor to update repo notes.
- `gitlib dependabot check|show|dismiss|restore` reports which Dependabot PRs on starred repositories can be merged,
  shows the last saved report, and puts PRs aside (see [Dependabot watch](#dependabot-watch)).
- `gitlib appsec …` (only with appsec on, except `status`): the watched list and releases, scans and results, issues
  and triage, secrets and the hashing key, rules, the CVE search, release reports, SBOMs, SBOM differences and exports
  (see [Application security](#application-security-appsec); `gitlib appsec <command> --help` for each one's options).
- `gitlib planning backup [path]` snapshots the planning database (see [Planning](#planning)).
- `gitlib migrate` brings the databases up to this version's schema and says what changed. Opening gitlib does this
  anyway; `scripts/deploy.sh` runs it on its own so a failing migration stops the deploy with a clear message.
- `gitlib backup create [dir]` writes a verified archive of everything gitlib stores that cannot be rebuilt
  (config, notes, descriptions, favorites, planning, appsec's data and secret-hashing key) to `dir` (default `$GITLIB_BACKUP_DIR`, else
  `<gitlib home>/backups`); `--keep N` prunes older archives.
- `gitlib backup verify <archive>` checks checksums, SQLite integrity and schema version without restoring.
- `gitlib backup restore <archive>` describes the archive; add `--yes` to replace the current data (the old data
  is saved first). Stop the web app before restoring. See [Backup and restore](#backup-and-restore).

## TUI Mode

Launch the full-screen terminal UI with:

```bash
gitlib tui
```

The TUI mirrors the current CLI capabilities:

- Repo list
- Repo detail view
- Compact notes editor
- Scrollable rendered `README.md` preview from the repo root
- Remote landing-page links for configured remotes
- Refresh scan
- Note editing

Keybindings:

- `q` and `Ctrl+C` quit the TUI
- `r` refreshes repo data and runs a scan
- `/` focuses search
- `e` enters notes edit mode
- `v` opens the selected repo in VS Code
- `o` opens the preferred remote landing page in your browser
- `w` shows or hides linked git worktrees (hidden by default)
- `Ctrl+S` saves notes
- `Esc` cancels note editing or leaves the focused input

- `Tab` / `Shift+Tab` cycle focus: repo list, README pane, search, technology filter, notes-only checkbox, worktrees checkbox
- Arrow keys, `PgUp`/`PgDn`, `Home` and `End` move through the repo list or scroll the README
  (whichever has focus)
- `Space` or `Enter` toggles the "Notes only" or "Worktrees" checkbox when it has focus

To scroll a long `README.md`, press `Tab` once to move focus into the README pane, then use
the arrow keys or `PgUp`/`PgDn`. Press `Esc` to return to the repo list.

### Mouse

The TUI enables terminal mouse reporting, so you can:

- click a repo row to select it, and click the search / technology fields, the "Notes only"
  and "Worktrees" checkboxes, or the README pane to focus them
- click the Notes box to start editing, then click inside it to place the cursor
- click the shortcut bar at the bottom (Refresh, Search, Edit, VS Code, Open Remote, Save,
  Cancel, Quit) instead of using the keys
- scroll the wheel over the repo list (moves the selection) or the README / notes

While mouse reporting is on, most terminals need **Shift** (Option on macOS Terminal/iTerm2)
held to select text with the mouse. Keyboard control is unchanged.

## VS Code Launcher

Gitlib defaults to launching VS Code with:

```toml
vscode_command = ["code", "--new-window"]
```

You can change that in `~/.git-library/config.toml` if you use another build, for example:

```toml
vscode_command = ["code-insiders", "--new-window"]
```

The default requires the `code` shell command to be installed and available on `PATH`.

### How to Configure

Your `~/.git-library/config.toml` needs:

```
roots = [
    "~/git",
]

vscode_command = [
    "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code",
    "--new-window",
]

ignore_dirs = [
    ".git",
    "node_modules",
    ".next",
    "dist",
    "build",
    "venv",
    "env",
    "obj",
    "bin",
    "lib",
    "include",
    ".pytest_cache",
]
```