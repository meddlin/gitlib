# SDLC graph v2.0: implementation plan

Status: **planned** (2026-12-18). Nothing is built. This plan breaks v2.0 into slices, epics and steps sized as
issues. The design it builds on is [`sdlc-graph.md`](sdlc-graph.md), which covers the questions, the nodes and edges,
storage, query surfaces and the owner's decisions. It also follows the v1.0 notes:
- `docs/appsec-platform.md`: where appsec lives;
- `docs/appsec-time-model.md`: how time is recorded;
- `docs/appsec-identities.md`: what everything is keyed by.

## What v2.0 is

v2.0 joins what gitlib already records into one graph you can query, report on and draw. Its nodes are:
- planning issues;
- merge requests;
- commits;
- scans;
- SBOMs and packages;
- advisories;
- issues;
- releases.

It adds the one big fact gitlib does not record yet: **merge requests**. It answers these questions:

1. Which commit, merge request, scan, SBOM and release connect to each other?
2. Which merge request brought an issue in, and which one took it out?
3. What changed between two releases?
4. What is connected to this planning issue?
5. Which merged work was never scanned?
6. All of the above as gitlib knew it at a time, with core's data labelled "now only".

**It is part of appsec.** With the appsec switch off, no graph page, panel, CLI command or job does anything, and the
rest of gitlib is unchanged.

## Decisions made for this plan

Made by the owner on 2026-12-18. The reasons and the options weighed are in `docs/sdlc-graph.md`, "Decisions".

| Question | Decision |
|---|---|
| Storage and query | SQLite in place: edge declarations over the existing fact tables, read through one read-only connection that attaches all three databases. No new engine |
| GUAC | Borrow its names and identity rules, and build a feed: an export bundle plus an optional `guac` compose profile |
| Merge requests | From GitHub and GitLab list endpoints for watched copies with a forge copy; for local-only repositories, inferred from merge commit messages and labelled as inferred. Append-only facts in `appsec.db` |
| Planning ↔ merge requests | Forge closing references, agent jobs, and links made by hand (recorded facts). Planning data is shown "now only" |
| Query surfaces | Web pages ("Connected to" panels and a drawn graph page), CLI (`gitlib graph …`), and read-only SQL (`gitlib query`, CLI only). The MCP server is v4.0 |
| Drawing | React Flow (`@xyflow/react`, MIT) with an ELK layered layout (`elkjs`, EPL-2.0) |
| Merge request history | Every merge request merged into the default branch, plus open ones, on the first sync; incremental after that |
| Switch | Behind the appsec switch |

Smaller choices this plan makes. Change any of them before its step starts.

- The graph code is `packages/appsec/src/graph`. Edge declarations are a list the reader takes, so v3.0 can add its
  own.
- Merge request sync runs in the web app, because the forge clients live there, as identity syncs do. The CLI infers
  merge requests from merge commits only.
- A merge request's description, comments, reviews and CI results are not stored.
- The "Connected to" panel shows one hop. The graph page shows two by default, up to four, and at most 200 nodes
  before it asks you to filter.
- Performance target: a neighbourhood of depth 2 in under 200 ms on the owner's data. This is measured in slice 1,
  before any page depends on it.

## Rules for every step

- **Behind the switch.** Every page, panel, server function, CLI command and job checks the appsec switch (v1.0's
  `requireAppsec` and the CLI gate).
- **Facts are append-only** and written through recordings. The graph itself writes nothing; only the merge request,
  link and sync modules write facts.
- **Keys** follow `docs/appsec-identities.md`. A fact with no stable key is not recorded.
- **"As of" everywhere.** Every read takes `asOf`, and returns edges labelled as of, immutable, derived or now only.
  A test asserts the label on each edge declaration.
- **Core never imports `@gitlib/appsec`.** Core's data reaches the graph only through the `graph_*` views core owns.
- **No secret values**, and nothing a scrubber would catch, in any export or page. The GUAC bundle goes through
  slice 6's scrubber.
- **Tests use fakes** for git, the forges and the clock, as v1.0's tests do.
- **Pinning** follows `AGENTS.md`: GUAC's images by digest, and actions by full SHA.
- Each step updates the README or `docs/runbook.md` where it changes what a user sees or runs.

## Slices

Each slice ends with something usable. The steps are listed under their epics below.

| Slice | Delivers | Epics |
|---|---|---|
| 1. The graph over v1.0's facts | `gitlib graph show` answers "what is this release, commit, SBOM or issue connected to?" as of any time, with no new facts | G1, G2, G3 (steps 1–2) |
| 2. Merge requests | Merge requests from the forge and from merge commits; question 1 complete; `gitlib graph between` for question 3 | G4, G5, G3 (step 3) |
| 3. Seeing it | "Connected to" panels, the merge request page and the drawn graph page with an as-of picker | G6 |
| 4. Planning and agents | Closing references, agent jobs and hand-made links; question 4 on the planning issue page | G7 |
| 5. In and out, and coverage | Which merge request brought an issue in and took it out (question 2); merged work never scanned (question 5) | G8 |
| 6. SQL and GUAC | `gitlib query` over documented views; the GUAC export and compose profile | G9, G10 |
| 7. Finish v2.0 | Docs, measurements on real data, a review of the switch and of "now only" labels | G11 |

What can run at the same time:

- **G10 (GUAC feed)** needs only v1.0's exports, so it can start at once, in parallel with slice 1.
- After slice 1, **slice 2 (G4, G5)** and **G6 steps 1–3** (panels and the graph page over slice 1's nodes) touch
  different files and can run in parallel. G6 step 4, the merge request page, waits for G4.
- **Slices 4 and 5** can run in parallel once slice 2 is merged. Both add a migration, so whichever merges second
  renumbers, as in v1.0.
- **G9 (SQL)** can start once G2 is merged. It needs the edge declarations, not merge requests.

## Epics and steps

### G1. Read connection and graph reader

1. **Check `node:sqlite`.** Find out:
   - whether an attached file can be opened read-only by URI (`file:…?mode=ro`), or only through
     `PRAGMA query_only`;
   - whether `TEMP` views over attached files work on such a connection;
   - whether `node:sqlite` has an authorizer that can refuse `ATTACH`, `DETACH` and `PRAGMA` in user SQL.

   Record the answers in `docs/sdlc-graph.md` (open question 1).
2. **`GraphConnection`:** one read-only connection that attaches `appsec.db` (main), `gitlib.db` and
   `planning.db`. It opens only when appsec is on and `appsec.db` exists, and it works when `planning.db` does not
   exist yet.
3. **Edge declaration type and node kinds** (`graph/model.ts`): ends, source, time kind (`asOf`, `immutable`,
   `derived`, `nowOnly`) and GUAC name. Node IDs are `<kind>:<key>`, and a parser accepts the CLI's short forms.
4. **Reader:**
   - `node`, `neighbours` (depth, `usingOnly` edge filter, limit; one batched query per edge type per hop,
     with the frontier as JSON);
   - `path` (bidirectional, with a length cap).

   Each takes `asOf` and `validAt`. SQL is generated from the declarations through `asOfSql`, never written by
   hand per question.
5. **Measure** on a copy of the owner's `appsec.db`: depth 1, 2 and 3 from a busy release and from a popular package.
   Record the timings in `docs/sdlc-graph.md`. If depth 2 is over 200 ms, add `derived_graph_edges` here, before
   anything builds on the reader.

Done when: the reader returns a node's neighbourhood as of any time from fake facts in tests, and the timings are
recorded.

### G2. Edges over v1.0's facts

Needs G1.

1. **Identity edges:** `InLineage`, `Tracks`, `PointsAt`, `Tags` (the tag's commit as of the ship time, as the
   release report reads it).
2. **Scan and SBOM edges:**
   - `Scanned`: from scan recordings' detail, using the existing recordings indexes;
   - `HasSBOM` for commits and artifacts;
   - `Includes`, `VersionOf`;
   - `CertifyVuln`: each SBOM's newest match run as of T, with the run's source on the edge.
3. **Findings and issue edges:**
   - `HasFindings`, `UsesImage`;
   - `Found`: from `issue_links`, with merges followed as the Security pages follow them;
   - `Statement`: the OpenVEX status in force at `validAt`, as of `asOf`.
4. **Core views:**
   - `graph_planning_repos`, `graph_planning_issues` in a planning migration;
   - `graph_agent_jobs`, `graph_dependabot_prs` in `gitlib.db`'s schema;
   - a core test that each view still compiles after core's migrations;
   - `nowOnly` edge declarations for `FixInProgress`, `HandedTo` and `Opened`.
5. **One test per edge** with recorded and retracted facts: the edge appears as of after its recording, not before;
   a retraction removes it; core edges are labelled now only.

Done when: every edge in `docs/sdlc-graph.md` section 3 that needs no new facts is declared and tested.

### G3. CLI

1. **`gitlib graph show <node>`:** neighbours grouped by edge type, with `--depth`, `--as-of`, `--edges` and
   `--json`. Nodes named as `commit:<prefix>`, `release:<repo>@<tag>`, `sbom:<hash prefix>`, `issue:<display id>`,
   `package:<purl>`.
2. **`gitlib graph path <a> <b>`**, with the same options. Every `gitlib graph` command exits with the "appsec is
   off" message when the switch is off.
3. **`gitlib graph between <repo> <tag> <tag>`** (after G4 and G5): the merge requests merged between two tags, the
   SBOM difference (slice 6's `sbom-diff`) and the issues opened and closed, as of now or `--as-of`.

### G4. Merge requests from the forge

Needs G1. Runs in parallel with G5.

1. **Check the forges.** Read GitHub's and GitLab's docs and test against one real repository of each, with the
   owner's token:
   - whether GitHub's pull request list carries `merge_commit_sha`;
   - where GitHub's closing references come from without a call per pull request;
   - GitLab's `closes_issues`;
   - what GitLab returns for a fast-forward merge;
   - the page sizes.

   Record the answers in `docs/sdlc-graph.md` (open question 2).
2. **Migration 10:** `merge_requests` and `merge_request_closes` as in `docs/sdlc-graph.md` section 4, with
   `appendOnlySql` and `*_current` views.
3. **Sync:**
   - for each watched clone whose `origin` names a GitHub or GitLab copy, list merge requests targeting its
     default branch: every merged one on the first sync, then updated ones and all open ones;
   - a new row only when a stored column changes;
   - a `job` recording by `job:mr-sync`, with how many were seen, added and changed, and the rate-limit headroom
     left;
   - a lease shared with the CLI, like the scan lease.
4. **Schedule** with the identity sync, plus "Sync merge requests" on the repo's Security tab. Failures are recorded
   and shown like scan failures.
5. **Merge request nodes and edges:** `MergedAs`, `HeadAt`, `Targets`, `Closes`, and forge issue nodes.

Done when: a watched repository with a GitHub or GitLab copy has every merged merge request recorded, and a second
sync with nothing new adds no rows.

### G5. Commits and merge commits

Needs G1. Runs in parallel with G4.

1. **`derived_commits`:** each watched lineage's default-branch first-parent line, with parents, read with
   `git rev-list --first-parent --parents` from the clone's object store (`GIT_NO_LAZY_FETCH=1`,
   `GIT_OPTIONAL_LOCKS=0`, as "since when" does). It is rebuilt when the tip is no longer a descendant of the
   recorded tip. It is derived data, not facts.
2. **Merge commit inference:**
   - GitLab's `See merge request <path>!<n>`;
   - GitHub's merge and squash message formats, once G4 step 1 has read them from GitHub's docs;
   - written as `merge_requests` rows with `origin = merge_commit`, only for clones without a forge copy;
   - `gitlib graph sync` in the CLI, and the same pass in the web app's schedule.
3. **`Parent` and `Brought` edges.** `Brought` is the merge commit's second-parent range, or the squash commit
   itself. For rebase merges, follow whatever G4 step 1 found (open question 3).

Done when: a local-only repository with GitLab-style merge commits shows its merge requests, and every commit on the
default branch can be walked in SQL through `derived_commits`.

### G6. Pages

Steps 1–3 need slice 1; step 4 needs G4.

1. **Server functions** over the reader, behind `requireAppsec`: `graphNode`, `graphNeighbours`, `graphPath`, each
   with `asOf`.
2. **"Connected to" panel** (`components/appsec/connected-to.tsx`): one hop, grouped by edge type, "now only" and
   "inferred" badges, and links to each node's page. It goes on the commit view (slice 6's SBOM view), the release
   report and the Security issue page.
3. **Graph page** `/security/graph`:
   - React Flow nodes built from the shadcn components, laid out by ELK, layered left to right in SDLC order;
   - a depth control (1–4), an edge-type filter and an as-of picker;
   - "too many nodes" past 200, with a prompt to filter;
   - the node in the URL (`?node=…&asOf=…`), so a view can be linked.

   Add `@xyflow/react` and `elkjs`, pinned exactly. Run ELK in a web worker if layout takes over 100 ms on the
   measured neighbourhoods.
4. **Merge request page** `/security/mr/$id`: title, state, branches, merged-as commit, closing references, the
   "Connected to" panel, and a link to the forge.

Done when: from a release you can click through to its merge requests, scans, SBOM and issues, and see the same
neighbourhood drawn and as of an earlier time.

### G7. Planning and agents

Needs slice 2.

1. **Migration 11:** `issue_mr_links` (planning issue + merge request, `retracted`). It records the planning repo's
   stable ID and the issue number.
2. **Hand-made links:** "Link a merge request" on the planning issue page and "Link a planning issue" on the merge
   request page, with unlink. Both are `user:web` recordings. The CLI has `gitlib graph link` and
   `gitlib graph unlink`.
3. **Agent jobs:** the `HandedTo` and `Opened` edges join a job's GitHub issue and pull request URL to forge issue and
   merge request nodes by forge copy and number, never by the URL text alone.
4. **Planning issue panel:** the "Connected to" panel on the planning issue page, rendered by the web app only when
   appsec is on. Core's page has no appsec import.

Done when: a planning issue shows the merge requests linked to it or closing it, the agent job and pull request, and
the scans and releases of what they merged.

### G8. In and out, and coverage

Needs slice 2.

1. **Dependency issues:** run the "since when" walk forward as well as back, to find the first commit without the
   affected version. Then find the merge request whose `Brought` range or merged-as commit holds each end. The
   result is exact, derived, and cached in memory per process like "since when".
2. **Code and infrastructure issues:** the last scanned commit with the issue and the first scanned commit without
   it, as a range, with the merge requests merged in that range. Shown as "between".
3. **`IntroducedBy` and `RemovedBy` edges,** and both on the Security issue page.
4. **Unscanned merged work:** merge requests merged to a watched default branch, where neither the merged-as commit
   nor any commit before the next scanned one has a scan. Shown on the Security overview's coverage section and
   available as `gitlib graph unscanned`.

Done when: a dependency issue that was fixed shows the merge request that brought it and the one that removed it.

### G9. Read-only SQL

Needs G2.

1. **`gitlib query "<sql>" [--as-of T] [--format table|json|csv]`:**
   - opens an in-memory database and attaches the three files, using G1 step 1's answer;
   - creates `TEMP` views `graph_nodes`, `graph_edges` and one view per node kind, generated from the edge
     declarations with the time written into them;
   - sets `PRAGMA query_only`, then runs the SQL;
   - CLI only.
2. **Refuse escapes:** `ATTACH`, `DETACH` and writable `PRAGMA`s through the authorizer if G1 step 1 found one, or
   by refusing those statements before running them.
3. **Document the views** in `docs/sdlc-graph-views.md`: columns, one example query per question, and the rule that
   views are a contract and tables are not. A test fails if a view's columns change without that note changing.

### G10. GUAC feed

Can start at once.

1. **Check GUAC's ingestion** against GUAC v1.1.0's own images, pinned by digest, in a scratch compose project:
   - how a CycloneDX SBOM whose `metadata.component` names a repository at a commit becomes GUAC nodes;
   - whether slice 6's OpenVEX attaches to the same packages;
   - which backend persists (ent with Postgres);
   - what `guacone collect files` needs.

   Record the answers in `docs/sdlc-graph.md` (open question 4).
2. **`gitlib graph export --guac <folder>`:**
   - the CycloneDX SBOM of each watched repository's tip and tags, plus base images by digest;
   - the OpenVEX statements in force;
   - a manifest of what was written.

   It writes into an empty folder only, and everything goes through slice 6's scrubber.
3. **`guac` compose profile:** GUAC's GraphQL server and Postgres, and a one-shot `guacone collect files` over the
   export folder mounted read-only. It publishes no port beyond loopback, and runs no certifiers that reach the
   internet unless they are turned on. Images are pinned by digest.
4. **Runbook section:** exporting, starting the profile, opening GUAC's GraphQL, and stopping it.

Done when: one command exports, one starts GUAC, and a GUAC query finds a package gitlib reported in a watched
repository.

### G11. Finish v2.0

1. README and `docs/runbook.md`: the graph page, `gitlib graph`, `gitlib query`, merge request sync and the GUAC
   profile.
2. Measurements on the owner's real data (G1 step 5 again, now with merge requests), recorded in
   `docs/sdlc-graph.md`.
3. A review:
   - with appsec off, nothing graph-related runs or responds;
   - every core-sourced edge says "now only";
   - inferred merge requests are labelled everywhere they appear.
4. Update `docs/why-gitlib.md`'s question table and milestone row.

## Not in v2.0

- MCP server or chat-panel tools for the graph (v4.0).
- Builds, deployments and environments (v3.0). Their node and edge names are reserved in `docs/sdlc-graph.md`.
- A GraphQL API.
- An embedded graph database or graph algorithms (PageRank, components).
- History for core's data: planning and agent jobs stay "now only".
- Merge request descriptions, comments, reviews and CI pipelines or checks.
- References to planning issues parsed from merge request text.
- Forge issues beyond those a merge request closes or an agent job names.
- Reading anything back from GUAC.

## Open items, decided in their step

- Read-only attach and an authorizer in `node:sqlite` (G1 step 1).
- GitHub's list fields, closing references and message formats (G4 step 1).
- Rebase merges and `Brought` (G5 step 3).
- How GUAC ingests a commit's SBOM (G10 step 1).
- Whether `derived_graph_edges` is needed (G1 step 5).
