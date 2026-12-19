# Application security capability: where it lives

Status: **proposed** (2026-12-03, revised 2026-12-04 with the owner's answers to the decision drivers). The owner
signs off. This records where an application security (appsec) capability should live in relation to gitlib, how it
is switched on and off, and what stays possible for a hosted product later.

## Context

### Goal

gitlib was built partly as a **foundational data layer for appsec**. The long-term aim of gitlib plus appsec is a
**queryable SDLC**: one dataset, kept locally, that can answer questions across repositories, technologies,
dependencies, planning, pull requests and security findings. Why that needs gitlib and not just a forge:
[`why-gitlib.md`](why-gitlib.md).

The appsec capability has two parts:

- **Posture:** scanner results (dependencies, secrets, code, containers), triage state, suppressions, severity,
  policies and SLAs per repository.
- **Purple-team lab:** start a digital twin of an application, run sandboxed attacks against it, record which
  defences held and which broke, generate fixes where it broke, rebuild, and run the cycle again. It reads from and
  writes to the posture dataset.

### The owner's answers to the decision drivers

1. **Data:** appsec needs all of gitlib's data. gitlib is its data layer.
2. **Shared services:** gitlib and appsec are hard to separate. Dependabot watch is already appsec work inside gitlib.
3. **Deployment:** everything stays local-first. gitlib and appsec are expected to be used together.
4. **Scope:** the full posture model (findings, severity, triage, suppressions, scanner runs, policies, SLAs) plus the
   purple-team lab.
5. **Scanners:** they run near the system as separate Docker containers. gitlib and appsec only use them.
6. **UI:** one look and feel, from one shared component library, with no copied code.
7. **Modularity** is the goal, not a plugin system. The owner proposes a **feature flag** to turn appsec on and off.

There is also a secondary possibility that this becomes a **SaaS product or a GitHub App** for other developers.

### What the repository already has

- **No plugin system.** Each area is added directly to the workspaces: `packages/core/src/index.ts` re-exports
  `ai`, `dependabot`, `planning`, `search` and so on, and the web app's routes and server functions sit in
  `apps/web/src`. TanStack Start builds its route tree when the app is built (`routeTree.gen.ts`).
- **On/off switches already exist in config.** `[search] enabled` and `[ollama] enabled` in `config.toml`
  (`packages/core/src/config.ts`), with environment variables taking precedence. `docker-compose.yml` already uses
  a compose profile (`profiles: [tools]`) for a service that only starts on request.
- **Dependabot watch** (`packages/core/src/dependabot/`) set the patterns appsec would reuse: a backend interface
  with a fake for tests, a pure classifier, run results in `gitlib.db`, the user's decisions in `planning.db`, an
  in-app calendar scheduler, and a lease shared with the CLI.
- **Stable repository identity.** Planning follows a repository that moves by its **first commit**, not its path
  (README, "Repos in planning").
- **Inputs appsec needs are in `@gitlib/core`:** discovery, technology detection (`scanner.ts`), remotes, the
  GitHub token, planning issues, `ModelLane` (`ai/lane.ts`) for local-LLM work, and Meilisearch.
- **One component set.** The shadcn/ui components are in `apps/web/src/components/ui`, used by the one web app.
- **Single-user, no login.** The web container binds to loopback by default and has no authentication
  (`docker-compose.yml`).

## Decision (proposed)

### 1. Layered workspace packages in the gitlib monorepo

```text
packages/
  core/          @gitlib/core         SDLC data layer: repos, technologies, remotes, planning, Dependabot, search
  appsec/        @gitlib/appsec       posture: scanner runs, findings, triage, suppressions, policies, SLAs
  appsec-lab/    @gitlib/appsec-lab   purple-team lab: twins, attack runs, results, fix loop
apps/
  web/           one web app, with a Security section when appsec is on
  cli/           one CLI, with `gitlib appsec ...` commands when appsec is on
```

Each package depends only on the layers below it: `appsec-lab` → `appsec` → `core`. Nothing in `core` imports
from `appsec`. Like `core`, the new packages have no terminal or browser dependencies.

**Modularity comes from the package boundaries. The feature flag only switches the module on or off.** A flag on
its own does not make code modular: if appsec code were spread through `core` behind `if (appsec)` checks, the flag
would work and the code would still be tangled.

### 2. On/off switches that work like the `[ai]` switch

```toml
[appsec]
enabled = false     # posture

[appsec.lab]
enabled = false     # purple-team lab; needs appsec.enabled
```

Both are off by default and separate from `[ai]` and every other switch. Like the `[ai]` main switch
(`loadAiConfig`, `ai-settings.ts`), each can be set on the Settings page (saved in `appsec-settings.json` in the app
home and applied without a restart), in `config.toml`, or by environment variable (`GITLIB_APPSEC_ENABLED`,
`GITLIB_APPSEC_LAB_ENABLED`). The environment wins, then the Settings page, then `config.toml`. Code reads them
through one function rather than from config directly, so how switches are decided can change in one place.
(Decided 2026-12-14.)

When a flag is **off**:

- its database migrations do not run, and no appsec database file is created;
- its scheduler, background jobs and scanner calls do not start;
- the Security section is not shown in the navigation; its routes and server functions return 404;
- its CLI commands say the feature is disabled and how to enable it;
- the scan runner (below) is sent no jobs. Its container is only built and started when the `appsec` compose
  profile is enabled.

Turning a flag off **keeps** existing data, and turning it back on picks it up again. The code is always included
in the build; only its use is switched. That fits TanStack Start's build-time route tree, which a plugin loaded
while the app is running would not.

### 3. One UI library

While there is one web app, appsec pages use `apps/web/src/components/ui` like every other page, so there is one
library and nothing is copied. Appsec-specific components go in `apps/web/src/components/appsec/` and build on the
shared ones. Rule: no appsec copies or forks of base components. If a second app appears (a hosted dashboard or a
GitHub App's pages), the base components move to `packages/ui` (`@gitlib/ui`) **before** that app is built, and
both apps import them from there.

### 4. Data model for a queryable SDLC

- Facts about code are keyed to the **commit SHA** they describe; everything else to the repository's **lineage**
  (its first commit, reached by first parents from the default branch) or to one **copy** of it. Never to a path
  alone. Decided in `docs/appsec-identities.md`.
- Appsec has its own database file, `appsec.db`, in the app home. It is created only when the flag is on and is
  added to `backup.ts`. Large lab output (logs, traces, captured traffic) is stored as files under the app home,
  with an index in `appsec.db`.
- **Writes** are owned by each module: only `@gitlib/appsec` writes appsec tables, only `@gitlib/core` writes
  core's.
- **Reads** across the whole dataset are the point of a queryable SDLC, so they go through one **read-only query
  layer**: SQLite `ATTACH` of `gitlib.db`, `planning.db` and `appsec.db` on a read-only connection, with documented
  views over them. The CLI, the chat panel and any later integration use the views, not the tables, so tables can
  change without breaking queries. Designing that layer is its own decision (see "Open questions").
- **Time:** every appsec fact records when it was true and when gitlib learned it, in append-only tables. Decided
  in `docs/appsec-time-model.md`.

### 5. Scanners run in a separate scan runner service

Scanners (for example Syft, OSV-Scanner, Gitleaks, Semgrep) run inside one **scan runner** service
(`apps/scan-runner`), modelled on `apps/agent-worker`: only `web` talks to it over the Compose network, it publishes
no port, and its image carries the scanner binaries copied from their official images pinned by digest. It is under
`profiles: [appsec]` in `docker-compose.yml` and mounts the repos directory read-only. The contract between appsec
and a scanner is its output format (SARIF where the tool supports it, otherwise its JSON), so a scanner can be
swapped without changing appsec's model.

No container gets the Docker socket: with access to the socket a process controls the host, and the web app has no
login. Dependency vulnerabilities are found by making an SBOM once per commit and running a matcher over stored SBOMs
on a schedule; each match run is a recorded fact (`docs/appsec-time-model.md`, "Matching"). The tools and steps are
in `docs/appsec-v1-plan.md`.

### 6. Purple-team lab as its own module behind its own flag

The lab runs builds of real code and offensive tooling, so it is a different risk from posture and gets its own
package, flag and design note before it is built. Constraints this decision fixes now:

- Twins and attack tools run on a compose network marked `internal: true`, with no route to the LAN or the
  internet. Attack targets are limited to that network in code, not only by convention.
- A **lab controller** service, separate from the web app, is the only thing that starts and stops containers.
  The web app sends it requests; it never gets the Docker socket itself.
- Generated fixes come out as branches or patches for the owner to review. The loop never pushes, merges or
  deploys, and it stops after a set number of rounds.
- The lab requires either loopback-only access or authentication. It refuses to start if gitlib is bound beyond
  loopback (`GITLIB_BIND`) without a login in front of it.

### 7. Posture may run on the LAN without a login, as a beta

Decided 2026-12-14. Appsec posture (not the lab) can be switched on while gitlib is reachable on the LAN without a
login, as the AI features can. Secret values and the code around them are never stored or shown, and a login comes
before gitlib is ever reachable from the internet.

**Reviewed for v1.0 (2026-12-18), on a real stack.** Two rules held:

- *No secret values anywhere.* Fake tokens of six kinds (GitHub, GitLab, AWS key pair, Slack, Stripe) and a private
  key, committed to scratch repositories, were looked for, whole and as 16-character pieces, in `appsec.db` and its
  journal, the whole data volume, the key volume, the runner's scratch volume and `/tmp`, every container's log,
  Meilisearch's documents, the backups, every export (CycloneDX, SPDX, SARIF, JSON, CSV, OpenVEX) through the download
  route and the CLI, every appsec CLI read, the pages' server-function responses and the rendered pages (overview, repo
  tabs, CVE search, release report). None was found; the same search finds every one of them in the repositories. The
  end-to-end test `apps/web/test/appsec-secrets-end-to-end.test.ts` checks the same paths on every run.
- *Idle when off.* With `GITLIB_APPSEC_ENABLED` unset and nothing else set, and again after switching appsec off in
  Settings: `/security`, the appsec server functions and the export route answer 404, the repository page has no
  Security tab, every `gitlib appsec` command but `status` exits 1, `appsec.db` is not written, and the scan runner
  sent no packet (150 s with the variable unset, 105 s after Settings).

**The known risk of the beta: what anyone who can reach gitlib can do, without a login.** Server functions refuse
requests from other websites (TanStack Start checks the request's origin), so a page elsewhere cannot drive them from
a visitor's browser; anything that can send an HTTP request to gitlib directly can.

| They can | Through | Notes |
|---|---|---|
| Turn appsec on or off | Settings | Not when `GITLIB_APPSEC_ENABLED` is set: the switch is locked. Off hides appsec and stops scans; nothing is deleted |
| See every finding: vulnerable packages and versions, secrets (rule, file, line, commit, rotation status; never the value), code and infrastructure findings (rule, file, lines; never the code) | The Security page, each repository's Security tab, the CVE search, release reports | The locations of secrets are the most sensitive part: they say where to look in a repository the reader can already read, if they can reach the clone |
| Download every SBOM and every export | The download route `/api/appsec/export`, the SBOM view | Read-only. A GET, so another website can make a visitor's browser download one, but cannot read it |
| Suppress and unsuppress issues, merge, unmerge and split them, correct advisory aliases | The triage buttons and dialogs | Recorded with `user:web`, never deleted: the history shows every change and it can be undone, but not who made it |
| Set a secret's rotation status (rotated, in progress, not a secret) | A secret's row | Closes it as above, with the same history |
| Start scans: Scan now, Rescan tags, Sync now | The Security page and repo tabs | Costs CPU and network (OSV and registry downloads); one scan per repository at a time |
| Add repositories to the watched list and remove them | The repository list, the Security page | Only repositories gitlib already lists (under the scan roots). Removing one stops its scans; what was recorded stays |

Not reachable from the web: the CLI-only commands (`ship-time`, `rules alias`, `secret-key --new`, `rematch`), the
secret-hashing key itself, and anything outside the repositories gitlib lists. What gitlib's other pages allow without
a login (notes, planning, AI hand-off) is unchanged by appsec.

## Options considered

### Option A: Plugin system

Design an extension API and load appsec through it at runtime.

**Rejected.** The owner's goal is modularity and an on/off switch, which packages plus a flag provide without an
extension API to design, version and maintain. A plugin system pays off when several people write plugins; here
there is one author. Loading pages while the app is running would also fight TanStack Start's build-time routes.

### Option B: Standalone project with a similar UI

**Rejected** by the owner's answers 1, 3 and 6: appsec needs all of gitlib's data, runs alongside it locally, and
must share one UI library. A separate project would mean rebuilding or extracting most of gitlib before any appsec
work, and the UI would drift.

### Option C: Appsec code inside `@gitlib/core`, behind a flag

Put appsec directly into core, as Dependabot watch is.

**Rejected** for anything beyond Dependabot. The flag would work, but appsec and core code would be mixed, core
would stop being a neutral data layer, and the lab's heavy, risky code would sit in the package everything imports.

### Option D: Layered packages in the monorepo, one app, feature flags (proposed)

As in "Decision" above.

| Dimension | Assessment |
|-----------|------------|
| Up-front cost | Low to medium: two new packages, a flag function, a compose profile; follows existing patterns |
| Reuse of gitlib | Full: data, scheduler, lease, `ModelLane`, planning, search, UI |
| Modularity | Enforced by package dependencies (`lab` → `appsec` → `core`), switched by flags |
| Queryable SDLC | Good: shared identities and one read-only query layer across all databases |
| Local-first | Yes: one app, one compose file, SQLite |
| Path to SaaS or GitHub App | Open: domain packages are pure and portable (see below) |

**Pros:** fastest route to useful features; one UI; posture and lab build directly on gitlib's data; can be
turned off whole.
**Cons:** gitlib's scope grows a lot; the package rules need checking (an import-boundary lint rule); the lab adds
real operational risk to a machine on the LAN, which the constraints in decision 6 address.

**Variant D2:** a second web app (`apps/appsec`) in the same monorepo, sharing the packages and an extracted
`@gitlib/ui`. Not needed for local use; worth considering only if a hosted product needs a separate deployment.

## Keeping a SaaS or GitHub App open

Not a goal now, so nothing is built for it. These choices cost little today and keep the option open:

- **Stable identities**, not paths: first commit and commit SHA (decision 4). A hosted service sees repos through
  a GitHub App installation, not a home directory.
- **Pure domain packages.** `@gitlib/appsec`'s classifiers, triage rules and SLA logic take data in and return
  results, as Dependabot's `classify` does. A GitHub App checking pull requests could reuse them unchanged.
- **Storage behind store classes** (as `store.ts` and `planning/store.ts` already are), so SQLite could be
  replaced by a server database without changing domain code.
- **Scanners and lab behind container contracts**, which map to hosted workers.
- **Flags read through one function**, which could later read per-account plans or entitlements.

What a hosted product would still need, and this decision does not build: accounts and authentication,
multi-tenant data separation, a server database, hosted job workers, billing, and GitHub App webhooks. The lab is
the hardest part to host, because it runs other people's code and attack tooling. If a hosted product happens, a
GitHub App that reports posture on pull requests is the most likely first step, and a hosted lab the last.

## Consequences

Easier:

- Choosing scanners per repo from the technologies gitlib already detects.
- Linking findings to planning issues, pull requests, Dependabot results and search.
- Queries across the whole SDLC through one read-only layer.
- Trying appsec, or switching it off, without affecting the rest of gitlib.

Harder:

- gitlib becomes a much larger product; its README and docs need a clear split between the core library and
  appsec.
- The package boundaries need tooling to stay honest: a lint rule that rejects imports from `appsec` in `core`,
  and from `appsec-lab` in either.
- Running scanners and a lab adds containers, disk use and attack tooling to the owner's machine.

To revisit:

- If a hosted product becomes a real goal: extract `@gitlib/ui`, consider variant D2, and write a decision on
  authentication and tenancy.
- Before gitlib is ever reachable from the internet: authentication comes first.

## Open questions

1. **Query layer design:** views only, or also a query command (`gitlib query`), the chat panel, or an MCP server.
   What the first questions it must answer are (they decide which views to write).
2. **Dependabot watch:** decided 2026-12-14. It stays where it is and keeps working with appsec off; with appsec on,
   a dependency issue shows an open Dependabot PR as a fix in progress.
3. **Scanners:** the approach is decided (decision 5); the exact tools are confirmed in the first scan-runner step of
   `docs/appsec-v1-plan.md`.
4. **Severity and SLAs:** v1.0 has no SLAs and shows each issue's age (decided 2026-12-14). An advisory group takes
   the highest severity of its advisories; revisit when SLAs are added.
5. **Lab design** (its own note): how a twin is described and built, which attack tools, how a result is judged
   a breach or a held defence, which model writes fixes (the local Ollama box has 12 GB of VRAM), and the round
   limit.

## Action items

1. [ ] Owner signs off on option D, or says what to change; update this note's status.
2. [ ] Add `isFeatureEnabled` and `[appsec]` / `[appsec.lab]` to `config.ts`, with tests.
3. [ ] Create `packages/appsec` (empty) and the import-boundary lint rule.
4. [ ] Add `appsec.db` with its first migration, created only when the flag is on, and include it in `backup.ts`.
5. [ ] Build one end-to-end slice: scan runner and one scanner under `profiles: [appsec]` → SARIF parsed → findings
       stored → listed on a Security page that is hidden when the flag is off.
6. [ ] Write the query-layer decision (open question 1).
7. [ ] Write the lab design note (open question 5) before any lab code.
