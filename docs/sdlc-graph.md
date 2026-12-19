# SDLC graph (v2.0): what it is and where it lives

Status: **proposed** (2026-12-18), with the owner's answers to the eight questions under "Decisions" recorded the same
day. The owner signs off. Nothing is built. This decides the first version of gitlib's SDLC graph:
- which questions it answers;
- what its nodes and edges are;
- where each fact comes from;
- how it is stored and queried;
- how v3.0's builds and deploys attach to it later.

The steps are in [`sdlc-graph-v2-plan.md`](sdlc-graph-v2-plan.md).

It builds on:
- [`appsec-platform.md`](appsec-platform.md): decision 4, "Data model for a queryable SDLC", and open question 1, the
  query layer;
- [`appsec-time-model.md`](appsec-time-model.md): every fact has a recorded time and a valid time, in append-only
  tables;
- [`appsec-identities.md`](appsec-identities.md): what everything is keyed by;
- [`why-gitlib.md`](why-gitlib.md): v2.0 "starts by studying" OpenSSF GUAC.

## Context

### What v1.0 left for v2.0

v1.0 answers three questions with reads built for them:
- CVE exposure, with "since when";
- the open findings and their triage;
- the release report ("what did we know when we shipped").

Each is a module in `packages/appsec/src/reports` that knows exactly which tables to join. That works for three
questions. But every new question means a new module, and nothing answers "what is this connected to?" for any
arbitrary thing.

The why-gitlib note promises the next step: "which commit, merge request, scan, SBOM and release connect to each
other?", drawn as commit → merge request → scan → SBOM → release. The platform decision promised a read-only query
layer across `gitlib.db`, `planning.db` and `appsec.db`. That layer moved to v2.0.

### What gitlib records today

Checked against the code on 2026-12-18: `packages/appsec/src/db/migrations.ts` (appsec migrations 1–9) and
`packages/core`.

| Fact | Where | Kept how | Key |
|---|---|---|---|
| Recordings (who wrote what, when, from which source) | `appsec.db` `recordings` | append-only, `recorded_at` strictly increasing | id |
| Copies, lineages, remotes, the watched list | `appsec.db` `local_copies`, `forge_copies`, `copy_lineages`, `copy_remotes`, `watched_copies` | append-only | copy key, lineage root |
| Refs → commit | `appsec.db` `ref_observations` | append-only | copy + ref |
| Releases and ship times | `appsec.db` `releases` | append-only, one row per source | copy + tag |
| Scans (SBOM, code, infrastructure, image, secret) | `appsec.db` `recordings` of kind `scan` and `secret_scan` | append-only | recording id |
| A commit's SBOM | `appsec.db` `sbom_observations` → `sboms`, `sbom_components` | append-only; each SBOM stored once per content | copy + commit; the SBOM's SHA-256 |
| Match runs and results | `appsec.db` `sbom_matches`, `match_results`, `advisory_versions` | append-only | SBOM; advisory id + modified |
| Code and infrastructure findings | `appsec.db` `finding_observations` → `finding_sets`, `finding_set_items` | append-only; each set stored once per content | copy + commit + kind |
| Base images | `appsec.db` `dockerfile_images`, `image_resolutions`, `image_sboms` | append-only | copy + commit; image digest |
| Secrets | `appsec.db` `secret_findings`, `secret_scan_heads`, `secret_rotations` | append-only | occurrence; issue |
| Issues, occurrence links, merges, OpenVEX statements | `appsec.db` `issues`, `issue_links`, `issue_merges`, `issue_statements` | append-only | issue key; occurrence |
| Repositories by path, technologies, notes | `gitlib.db` `repos`, `repo_technologies` and others | updated in place | path |
| Planning issues, projects, milestones, epics | `planning.db` `local_issues`, `projects`, `milestones`, `epics`, `planning_repos` | updated in place | row id; planning repo + number |
| Dependabot's checks of pull requests | `gitlib.db` `dependabot_runs`, `dependabot_findings` | a row per check | lowercased slug + PR number |
| Issues handed to an agent, and the PR it opened | `gitlib.db` `agent_jobs` (`issue_url`, `pr_url`) | updated in place | job id |

Three gaps matter for the graph:

1. **Commits are not nodes.** A commit SHA appears as a column in observations, refs and occurrence links, but
   nothing records a commit's parents. Parents never change, so they can be read from git (as "since when" already
   does) or cached as derived data.
2. **Merge requests are not recorded at all.** When a page is shown, the web app fetches a repository's open pull
   requests and issues from GitHub or GitLab (`apps/web/src/server/github-lists.server.ts`), and it keeps nothing.
   Dependabot watch and agent jobs refer to pull requests by slug and number, or by URL. Both live in tables that
   are updated in place.
3. **Core's data has no history.** Planning rows are updated in place, and the time model covers only appsec's fact
   tables. So the graph can show core's data as it is now, not as it was.

### What GUAC is, and what it is used for

[GUAC](https://github.com/guacsec/guac) is short for "Graph for Understanding Artifact Composition". It is an
open-source project of the Open Source Security Foundation (OpenSSF): Apache-2.0, in OpenSSF's "Incubating" stage.

**Its purpose is software supply-chain security for an organisation that already produces security documents.**
Build systems and scanners emit SBOMs (lists of the packages in a piece of software), SLSA provenance (which source
and which builder produced a binary), VEX statements ("this vulnerability does not affect us, because…"), and
vulnerability and OpenSSF Scorecard results. Each is a separate file. GUAC collects all of them and joins them into
one graph. That lets a security team ask questions no single document answers:
- "Which of our container images contain log4j 2.14, and which source repository built them?"
- "Is this binary built from a commit we trust?"
- "Which packages that we ship have a known vulnerability and no VEX statement?"

How it does that:
- **Ingestion.** Collectors pull documents from files, Git, GitHub, OCI registries, S3, GCS, deps.dev and other
  places. Certifiers add facts of their own, such as OSV vulnerabilities and Scorecard results. A NATS message bus
  passes documents to an ingestor, which writes the graph.
- **Model.** Six kinds of node: Package (by purl), Source (a repository, at a tag or commit), Artifact (a file or
  image, by digest), Builder, Vulnerability and License. Evidence edges link them, such as IsDependency,
  IsOccurrence, HasSBOM, HasSLSA, CertifyVuln (with the scanner and database version) and CertifyVEXStatement.
  Every edge records its origin and the document it came from.
- **Querying.** Through a GraphQL API (neighbours, paths, and lists per type), a small REST API and the `guacone`
  command line.

What GUAC does not cover is most of gitlib's world:
- It has no commits as entities, no merge requests, issues, releases, CI runs or deploys.
- Its only notion of time is a lower bound on some edges (`knownSince`, `timeScanned`). It cannot say what was known
  at a past moment, and it allows deletes.
- It is a multi-service server: Go services, NATS, and Postgres for persistent storage (SQLite is unsupported).

So it is the closest existing tool to gitlib's supply-chain half. It is not a home for the SDLC graph. "Options
considered" covers what gitlib takes from it.

## The questions v2.0 answers

Every node and edge exists because one of these questions needs it. This is the rule the time model set for facts.

1. **Which commit, merge request, scan, SBOM and release connect to each other?** For any one of them, show what it is
   connected to:
   - the release's tag and commit;
   - the merge requests that brought the commit in;
   - the scans of that commit and what they produced;
   - the releases the commit shipped in.
2. **Which merge request brought this in, and which one took it out?** This covers an issue: a vulnerable dependency,
   or a code or infrastructure finding.
   - Brought in: the first scanned commit that had it, and the merge request that commit came with.
   - Taken out: the first scanned commit without it, and its merge request.
   - For dependencies the answer is exact, using the "since when" walk in both directions. For code and
     infrastructure it is a range between two scanned commits, with the merge requests merged in that range.
3. **What changed between two releases?** The merge requests merged between the two tags, the SBOM difference (slice 6
   has it) and the issues opened and closed, in one view.
4. **What is connected to this planning issue?**
   - the merge requests that close it or are linked to it;
   - the agent job it was handed to, and the pull request that came back;
   - the commits those merged as;
   - the scans and releases of those commits.
5. **Which merged work was never scanned?** A merge request merged to a watched default branch counts when its merge
   commit has no scan, and neither does any later commit before the next scanned one. This is coverage seen from the
   merge request side.
6. **All of the above, as gitlib knew it at a time.** Every question takes "as of", as v1.0's reports do: what gitlib
   had recorded by T. The parts that come from core (planning, agent jobs, Dependabot) are labelled "now only",
   because core keeps no history.

These are kept for later milestones, and the model leaves room for them:

- **v3.0:** which running deployments contain an affected package; what is deployed where, and built from which
  commit.
- **v4.0:** which merge requests an AI agent proposed as fixes, for which issues, and what happened to them. The
  graph's MCP tools come with this milestone too (decision 5).
- **v5.0:** which attack runs targeted which deployment of which commit.

## Options considered

### Constraints every option is checked against

- **Local-first:** no cloud service and no account.
- **Runs in the existing Compose stack** on a homelab machine. Every other container gitlib has is opt-in through a
  profile.
- **Facts stay bitemporal and append-only:** every edge can be read as of a recorded time, and nothing rewrites
  history.
- **No rewrite of v1.0's `appsec.db`:** the 9 migrations and their fact tables stay as they are.

### Storage and query

#### Option S1: SQLite in place, with a small graph layer (chosen)

The graph is not a second copy of the data. It is a read model over the fact tables that already exist:
- Each edge type is declared once in TypeScript: which table it comes from, which columns name its two ends, and
  how it is read in time. A `FactTable` spec is read as of a time; git data is the same at every time; core data is
  "now only".
- The graph layer turns these declarations into SQL. Neighbours are read one hop at a time, in batches: one query
  per edge type per hop, with the frontier passed as a JSON list.
- Long single-type walks, such as a commit's first-parent line, use `WITH RECURSIVE`.
- Everything runs on one read-only connection that `ATTACH`es `gitlib.db`, `planning.db` and `appsec.db`. This is
  the query layer the platform decision asked for.

Checked against the constraints:

| Constraint | Fit |
|---|---|
| Local-first, runs in Compose | Yes: no new process, image or dependency; `node:sqlite` already ships with Node 24 |
| Bitemporal, append-only | Yes, by construction: edges are the facts themselves, read through `asOfSql` exactly as the v1.0 reports read them |
| No rewrite of `appsec.db` | Yes: new facts (merge requests, links) are new tables in new migrations; existing tables are read as they are |

Facts read on 2026-12-18:
- **`node:sqlite`** is "Stability: 1.2 – Release candidate" in Node v24.24.0 (it changed in v24.15.0) and needs no
  flag. `ATTACH DATABASE` is supported. Loading extensions has to be turned on when the connection is opened
  (`allowExtension`), and gitlib needs no extension.
- **SQLite's `WITH RECURSIVE`**: `UNION` (not `UNION ALL`) does not queue a row it has queued before, which is how a
  walk survives cycles. A depth column with a `WHERE` bounds the walk. The recursive step cannot use window
  functions, so the "newest row per key as of T" ranking happens in an earlier CTE.
- **SQLite views** cannot take parameters, and a view stored in one database file cannot name another attached file.
  So the views that join all three databases are `TEMP` views, made on the read connection for the time asked about
  (see decision 5).

Pros:
- Nothing new to run or keep in sync.
- Each edge is the fact itself, so "as of" is exactly as correct as in v1.0.
- It uses the patterns the code already has (`FactTable`, `readAsOf`, `*_current` views).

Cons:
- No graph query language.
- No ready-made graph algorithms (PageRank, components).
- Deep traversals of the whole graph could be slow. The questions above are neighbourhood and path questions of
  bounded depth. If measurement says otherwise, a derived edge index (`derived_graph_edges`, rebuildable, not facts)
  can be added without changing any fact.

#### Option S2: An embedded graph database as a derived read model

Load the facts into an embedded graph database and query it with Cypher. Treat it as a projection to rebuild, never
as a store of record.

- **Kùzu** was the obvious choice and is gone. Its repository is archived (last release v0.11.3, 2025-10-10), and its
  npm package is deprecated.
- **LadybugDB** is the active fork ("formerly known as Kuzu"; MIT; `@ladybugdb/core` 0.23.1, 2026-11-29). It has
  Node bindings and a SQLite extension to load from. It went from 0.14 to 0.23 during 2026, so its API is still
  moving.
- **RyuGraph**, another fork, has been quiet since December 2025. **Bighorn** is archived.

Rejected for v2.0:
- It is a second store that has to be rebuilt or kept in step with every fact written.
- "As of" would mean either a projection per time asked about, or time filters on every relationship.
- The library is young and changing fast.
- The questions do not need what it adds (Cypher, graph algorithms).

It stays the first candidate if a later milestone needs graph algorithms. S1's edge declarations are what would load
it.

#### Option S3: DuckDB with DuckPGQ (SQL/PGQ)

DuckDB 2.0.1 (`@duckdb/node-api`) can `ATTACH` SQLite files in place. The DuckPGQ community extension (MIT) adds
SQL:2023 property-graph queries (`GRAPH_TABLE … MATCH`).

Rejected:
- DuckPGQ's README calls it "a work in progress". Its conformance list marks quantified paths and `ANY SHORTEST` as
  partial, and `OPTIONAL MATCH` as not implemented.
- DuckDB raises errors on SQLite's loosely typed values unless every column is read as text.
- It adds a second engine with its own native binaries, to save writing joins that S1 generates anyway.

#### Option S4: Run GUAC as the graph

Rejected, for the reasons in "What GUAC is":
- Persistent storage is Postgres only.
- It needs about six services and NATS.
- It has no commits, merge requests, issues or deploys.
- Its time model is a lower bound with deletes allowed, which would lose the bitemporal history v1.0 keeps.

#### Others looked at and rejected

- **CozoDB:** dormant since 2023; its time travel is valid time only.
- **`sqlite-graph`:** Cypher in SQLite, an alpha "not recommended for production use", Linux only.
- **FalkorDBLite:** starts a Redis server; FalkorDB is SSPL or AGPL.
- **Memgraph** (BSL) and **Neo4j** (GPL, on the JVM): servers far larger than the graph.

### How queries reach the graph

| Option | Verdict |
|---|---|
| TanStack Start server functions, as every page uses today | Chosen for the web app |
| CLI commands over the same library calls | Chosen |
| Read-only SQL over documented node and edge views (`gitlib query`) | Chosen (decision 5), CLI only |
| GraphQL (`graphql` 17, Pothos, GraphQL Yoga, Grafast 1.x are all maintained) | Not in v2.0. It would add a schema and a server for clients gitlib doesn't have. Edge names are kept GraphQL-friendly so it stays possible |
| MCP server or chat-panel tools | v4.0 (decision 5) |

### OpenSSF GUAC: feed it, embed it, or borrow from it

| Option | Verdict |
|---|---|
| Embed GUAC as gitlib's graph store | Rejected (option S4) |
| Borrow its ontology: names, identity rules, provenance fields | Chosen. Its names are a recognised vocabulary for the supply-chain half of the graph |
| Feed it: export what gitlib knows in formats GUAC ingests | Chosen too (decision 2). GUAC ingests CycloneDX and OpenVEX, which slice 6 already exports, so the feed is mostly packaging |

## Decisions

Asked on 2026-12-18. The owner's answer to each is recorded here, and the sections below are written to match.

| # | Question | Decision |
|---|---|---|
| 1 | How the graph is stored and queried | **SQLite in place** (option S1): a graph layer over the existing fact tables, with no new engine |
| 2 | How gitlib relates to GUAC | **Borrow its ontology, and build a feed:** use GUAC's names and identity rules for the supply-chain half, and in v2.0 export a bundle GUAC can ingest, plus an optional compose profile that runs GUAC beside gitlib |
| 3 | Where merge request facts come from | **The forge API, plus merge commits:** GitHub and GitLab list endpoints for watched copies that have a forge copy; for local-only repositories, merge requests inferred from merge commit messages and labelled as inferred. Stored as append-only facts in `appsec.db` |
| 4 | How planning issues link to merge requests | **All three kinds:** forge closing references, agent jobs (issue → PR), and links you make by hand, recorded as facts in `appsec.db`. Planning issues themselves are shown "now only" |
| 5 | Ways to query in v2.0 | **Web pages, CLI and read-only SQL.** The MCP server waits for v4.0 |
| 6 | Library to draw the graph | **React Flow** (`@xyflow/react` 13.1.0, MIT) **with ELK** (`elkjs` 0.12.2, EPL-2.0 or GPL-3.0-or-later) for a layered, left-to-right layout |
| 7 | How far back merge requests are read | **Every MR merged into the default branch**, plus open ones, on the first sync |
| 8 | Whether the graph has its own switch | **No: it is behind the appsec switch.** Revisit if people want the graph without scanning |

## Decision (proposed)

### 1. The graph is a read model, declared in one place

A new module, `packages/appsec/src/graph`, holds:

- **Node kinds**, each with a key format and a label read from its facts.
- **Edge declarations**, each saying:
  - its name and its two node kinds;
  - the table or view it comes from, and the columns that make each end's key;
  - how it is read in time: `asOf` (a `FactTable` read with `asOfSql`, so "newest row per key at or before T", with
    retractions and valid time handled), `immutable` (git objects: the same answer at every time), `derived` (computed
    on read from facts and git, as "since when" is), or `nowOnly` (core's tables, updated in place);
  - the GUAC name it maps to, where there is one.
- **A reader** that opens the read connection and answers:
  - `node`;
  - `neighbours`, with depth, an edge filter (GUAC's `usingOnly`) and a limit;
  - `path`, a bidirectional breadth-first search with a length cap;
  - `between`, for two releases;
  - `history`, which issue came in and went out where.

  Every call takes `asOf`, and where it matters `validAt`.
- **Results label their knowledge.** Each edge returned says whether it is as of T, always true, derived, or now
  only. Pages and the CLI show "now only" for core data when a past time is asked about.

Nothing in the graph writes facts. The facts it needs that do not exist yet (merge requests, links) are written by
their own modules, through recordings, like every appsec fact.

### 2. Node kinds

Keys follow `docs/appsec-identities.md`. A node's ID is `<kind>:<key>`.

| Node | Key | Comes from | GUAC equivalent |
|---|---|---|---|
| Lineage | root commit SHA | `copy_lineages` | Source (type/namespace/name) |
| Copy | copy key (`local:<uuid>`, `github:github.com:<id>`) | `local_copies`, `forge_copies` | Source |
| Commit | full SHA | any fact naming it; parents from git | Source with `commit` |
| Release | copy + tag | `releases` | Source with `tag` |
| Merge request | forge copy + number (GitHub PR number, GitLab IID); for an inferred one, the clone + number | new `merge_requests` facts | none |
| Scan | recording id | `recordings` of kind `scan`, `secret_scan` | the scan metadata on CertifyVuln |
| SBOM | SHA-256 of the normalised component list | `sboms` | the subject of HasSBOM |
| Package / package version | purl without version / with version | `sbom_components` | Package (name / version) |
| Advisory | advisory id | `advisory_versions` | Vulnerability (`vuln://<type>/<id>`) |
| Finding set | SHA-256 of the normalised set | `finding_sets` | none |
| Issue | issue key | `issues` | none (the subject of CertifyVEXStatement) |
| Artifact | `sha256:<digest>` | `image_resolutions`, `image_sboms`; v3.0 builds | Artifact (algorithm:digest) |
| Planning issue | planning repo id + number | `planning.db` `local_issues`, now only | none |
| Forge issue | forge copy + number | new `merge_request_closes` facts; `agent_jobs` | none |
| Agent job | job id | `gitlib.db` `agent_jobs`, now only | none |

Base images and (from v3.0) built images are both Artifacts. That is deliberate: it puts a deployed image and a
scanned base image in the same place in the graph.

### 3. Edge types

| Edge | From → to | Source | Time | GUAC name |
|---|---|---|---|---|
| `InLineage` | copy → lineage | `copy_lineages` | as of | |
| `Tracks` | local copy → forge copy | `copy_remotes` | as of | |
| `PointsAt` | copy → commit (with the ref name) | `ref_observations` | as of | |
| `Tags` | release → commit | `releases` + `ref_observations` at the ship time, as the release report reads it | as of | HasSourceAt (tag) |
| `Parent` | commit → commit | git, cached in `derived_commits` | immutable | |
| `MergedAs` | merge request → commit (merge, squash or rebase result) | `merge_requests` | as of | |
| `HeadAt` | merge request → commit (its source head) | `merge_requests` | as of | |
| `Brought` | merge request → commit (each commit it brought to the target branch) | git: the merge commit's second-parent range, or the squash commit itself | derived | |
| `Targets` | merge request → copy (with the target branch) | `merge_requests` | as of | |
| `Closes` | merge request → forge issue | `merge_request_closes` | as of | |
| `LinkedTo` | merge request ↔ planning issue | `issue_mr_links` (made by hand) | as of | |
| `HandedTo`, `Opened` | forge issue → agent job → merge request | `agent_jobs` | now only | |
| `Scanned` | scan → commit | the scan recording's detail (copy, commit) | as of | |
| `HasSBOM` | commit → SBOM; artifact → SBOM | `sbom_observations`; `image_sboms` | as of | HasSBOM |
| `Includes` | SBOM → package version | `sbom_components` | immutable (stored once per content) | HasSBOM `includedSoftware` |
| `VersionOf` | package version → package | the purl | immutable | the Package trie |
| `CertifyVuln` | package version → advisory, through a match run | `match_results` of each SBOM's newest run as of T | as of | CertifyVuln (with the scanner and database) |
| `HasFindings` | commit → finding set | `finding_observations` | as of | |
| `Found` | SBOM or finding set or commit → issue | `issue_links` (merges followed) | as of | IsOccurrence (in spirit) |
| `UsesImage` | commit → artifact | `dockerfile_images` + `image_resolutions` | as of | |
| `Statement` | issue → its OpenVEX status in force, as an edge property | `issue_statements` | as of, valid at | CertifyVEXStatement |
| `FixInProgress` | issue → merge request (an open Dependabot PR) | `dependabot_findings` | now only | |
| `IntroducedBy`, `RemovedBy` | issue → commit, then its merge request | the "since when" walk, run in both directions | derived | |

Reserved for v3.0, and named now so nothing else takes the names: `BuiltFrom` (build → commit), `Produced` (build →
artifact), `Deployed` (deployment → artifact) and `RunsIn` (deployment → environment). See section 9.

### 4. New facts in `appsec.db`

These are new migrations (10 onwards). Each table is append-only through `appendOnlySql`, has its own
`*_current` view, and is written in a recording.

- **`merge_requests`** (key: copy + number). Columns:
  - `origin`: `forge` or `merge_commit`;
  - state: `open`, `merged` or `closed`;
  - title;
  - source and target branch;
  - head SHA and merged-as SHA;
  - the forge's created, merged and closed times, as source times;
  - author login;
  - web URL.

  A new row is written when any of these changes. The description, comments and reviews are not stored: none of the
  questions needs them, and they can hold anything.
- **`merge_request_closes`** (key: merge request + forge issue, with `retracted`): the issues the forge says the
  merge request closes.
- **`issue_mr_links`** (key: planning issue + merge request, with `retracted`): links you make by hand, from either
  page. Actor `user:web` or `user:cli`.
- **`derived_commits`** is derived data, not facts. It holds each commit's parents and its position on the default
  branch's first-parent line, for each watched lineage, filled from git. It is rebuilt when a default branch is
  rewritten, and is what lets SQL users walk history. Under the time model's rules it can be deleted and rebuilt at
  any time.

Where merge requests come from (decisions 3 and 7):

- **From the forge.** The web app does this, because forge clients live there, as for identity syncs.
  - For each watched clone whose `origin` names a GitHub or GitLab copy, list its merge requests targeting the
    default branch: all merged ones on the first sync, then those updated since the last sync, plus every open one.
  - On GitHub that is `GET /repos/{owner}/{repo}/pulls?state=all` (up to 100 a page; `merged_at` tells merged from
    closed). On GitLab it is `GET /projects/:id/merge_requests` with `target_branch` and `updated_after`.
  - GitLab returns `merge_commit_sha`, `squash_commit_sha` and `sha` in the list. GitHub documents
    `merge_commit_sha` on the single-PR endpoint. Whether the list carries it is checked first (plan, G4 step 1).
  - Closing references come from GitLab's `/merge_requests/:iid/closes_issues`. For GitHub, the source is checked in
    the same step.
  - Each sync is a `job` recording, actor `job:mr-sync`, source `github pulls` or `gitlab merge_requests`.
- **From merge commits.** Both the CLI and the web app do this, with no network.
  - For a clone without a forge copy, read the default branch's first-parent line and recognise GitLab's default
    merge message (`See merge request <group>/<project>!<n>`). Recognise GitHub's merge and squash formats once
    they are checked against GitHub's documentation.
  - An inferred merge request has `origin = merge_commit`. It has a merged-as commit and a number, and no title
    beyond the commit's subject. It has no open state and no closing references.
  - When a clone gains a forge copy, forge rows take precedence. Inferred rows stay as history.

### 5. How the graph is queried (decision 5)

- **Library:** `@gitlib/appsec` exports the reader (section 1). The web app and the CLI call it; neither writes SQL
  of its own.
- **Web:**
  - A **"Connected to"** panel on the commit view (slice 6's SBOM view), the release report, a new merge request
    page, the Security issue page and the planning issue page. It shows one hop, grouped by edge type, each item a
    link.
  - A **graph page**, `/security/graph?node=…&asOf=…`. It draws the neighbourhood of one node with React Flow and an
    ELK layered layout, left to right in SDLC order (planning issue → merge request → commit → scan → SBOM →
    package → advisory → issue → release). It has a depth control, an edge-type filter and an as-of picker.
  - Every server function goes through `requireAppsec`.
- **CLI:**
  - `gitlib graph show <node>`, `gitlib graph path <a> <b>`, `gitlib graph between <repo> <tag> <tag>` and
    `gitlib graph sync` (merge commits only), each with `--as-of`, `--depth` and `--json`.
  - Nodes are named as people write them: `commit:<sha prefix>`, `release:<repo>@<tag>`, `mr:<repo>!<n>`,
    `issue:<display id>`, `planning:<slug>#<n>`.
- **Read-only SQL**, `gitlib query "<sql>" [--as-of T]`, CLI only:
  - It opens an in-memory database, attaches the three files, and creates `TEMP` views `graph_nodes` and
    `graph_edges` from the edge declarations, with the time asked about written into them. It then sets
    `PRAGMA query_only` and runs your SQL.
  - The two views, and the per-kind views under them, are documented, and their columns are a contract. Tables are
    not: queries that read tables may break between versions.
  - The web app never runs SQL you type: it has no login.

### 6. Behind the appsec switch (decision 8)

The graph is part of appsec:
- Its facts are in `appsec.db`, which exists only once appsec has been on.
- Its jobs (the MR sync and merge-commit inference) are appsec jobs and do not run when appsec is off.
- With appsec off, its server functions return 404, the graph page and every "Connected to" panel are hidden, and
  `gitlib graph` and `gitlib query` exit with the usual "appsec is off" message.

The planning issue page is core's. Its panel is rendered only when appsec is on, and core still never imports
`@gitlib/appsec`: the web app wires the panel in, as it does the Dependabot "fix in progress" link.

### 7. Core's data enters through views core owns

Core keeps owning its schema. Rather than have appsec read core's tables directly, core's migrations add a few views
named `graph_*` to `planning.db` and `gitlib.db`. Each one gives a node's key and label, or an edge's ends:
- `graph_planning_issues`, `graph_planning_repos`;
- `graph_agent_jobs`;
- `graph_dependabot_prs`.

Core's tests check that they still compile after its migrations. The graph reads only these views. This is the
platform decision's "documented views", applied to core.

### 8. The GUAC feed (decision 2)

- **`gitlib graph export --guac <folder>`** writes, for every watched repository's default-branch tip and tags:
  - the CycloneDX SBOM (slice 6's export, already passed through the secret scrubber);
  - the OpenVEX statements in force.

  It also writes base-image SBOMs by digest. Nothing in the bundle is new data. What goes in, and how GUAC turns a
  repository commit's SBOM into its own nodes, is checked against GUAC's ingestion before the step is built (plan,
  G10 step 1).
- **A `guac` compose profile**, off unless you start it:
  - GUAC's GraphQL server, with a persistent backend: GUAC supports only Postgres for that;
  - a one-shot `guacone collect files` over the export folder, mounted read-only;
  - images pinned by digest, as `AGENTS.md` requires.

  It runs no certifiers that reach the internet unless you turn them on. gitlib does not read anything back from
  GUAC.

### 9. How v3.0's builds and deploys attach

v3.0 adds builds and push-to-deploy to Proxmox, with throwaway environments. The graph is built so that this is new
facts and new edge declarations, not a redesign:

- **Builds:** a fact per build of a commit: builder, recording, outcome. Each output is keyed `sha256:<digest>`, as
  the identities note already reserves. A built image is an **Artifact**, the same node kind as a scanned base
  image. Its SBOM uses the existing `HasSBOM` edge, so packages, advisories and issues connect with no new work.
- **Deployments:** a fact per deployment of an artifact to an environment, valid over a wall-clock interval (from the
  deploy to its replacement or teardown), recorded like every fact. This is the time model's "valid over a
  wall-clock interval" case, and it also supplies the ship time the time model's decision 2 waits for.
- **Environments:** keyed by an ID gitlib assigns, with the Proxmox VM or container ID kept as data (IDs are reused),
  and a throwaway flag.
- **Edges:** `BuiltFrom`, `Produced`, `Deployed` and `RunsIn` (reserved in section 3). "Which running deployments
  contain an affected package" then reads: advisory → package version → SBOM → artifact → deployment, valid now.
- If v3.0's code lives in its own package above appsec, it contributes its edge declarations to the reader. The
  graph module already takes its declarations as a list.

## Consequences

Easier:
- A new question is usually new edge declarations plus a page, not a new reads module.
- Every view of the data can be asked "as of", and says which parts are "now only".
- The supply-chain half speaks GUAC's vocabulary, and gitlib's data can be loaded into GUAC.
- v3.0 deploys and v4.0 agent fixes have their node and edge names reserved.

Harder:
- The edge declarations become a contract for the views, and so for anyone's saved SQL.
- Merge request sync adds forge traffic. It is paged, incremental, and within GitHub's 5,000 requests an hour for a
  token, but a first sync of a very large repository is slow.
- The graph mixes facts with history and core data without it. Every page has to show the difference, and the
  "now only" label is part of the design, not a footnote.
- Two new web dependencies (React Flow, elkjs). elkjs is EPL-2.0: using it unchanged is fine, including in a hosted
  product, but changes to elkjs itself would have to be published.

To revisit:
- If measured traversals are too slow: add `derived_graph_edges` before considering another engine.
- If graph algorithms are wanted: LadybugDB as a projection (option S2), loaded from the edge declarations.
- If people want the graph without scanning: its own switch (decision 8), which means a home for the merge request
  facts outside `appsec.db`.

## Open questions

Each is answered in the plan step named, before it is built.

1. **Read-only attach:** whether `node:sqlite` opens attached files read-only through a `file:…?mode=ro` URI, or
   only through `PRAGMA query_only`. Also whether it offers an authorizer to refuse `ATTACH` and `PRAGMA` in
   `gitlib query`. (G1 step 1)
2. **GitHub merge commits and closing references:** whether the pull request list carries `merge_commit_sha`, and
   where closing references come from without a per-PR call. GitHub's default merge and squash message formats, read
   from its documentation. (G4 step 1)
3. **Rebase merges:** a rebased merge request brings several new commits and has no merge commit. `Brought` then
   needs the forge's list of commits or a range from the previous tip. (G5)
4. **What GUAC makes of a commit's SBOM:** which GUAC node the CycloneDX `metadata.component` becomes, and whether
   the OpenVEX statements attach to the same packages. (G10 step 1)
5. **History for core's data:** planning issues and agent jobs are "now only". Recording their changes as facts would
   be its own decision. It is not in v2.0.
6. **Retention:** merge request rows grow with every change seen, as other facts do. This is the time model's open
   question 3.

## Action items

1. [ ] Owner signs off on this note, or says what to change, and the status is updated.
2. [ ] Build v2.0 as in [`sdlc-graph-v2-plan.md`](sdlc-graph-v2-plan.md).
3. [ ] When v1.0's parallel edits are merged, update `docs/why-gitlib.md`'s milestone table and its GUAC row to point
       here.

## Sources

Read 2026-12-18. Versions and commits are as of that day.

- **OpenSSF GUAC:**
  - [github.com/guacsec/guac](https://github.com/guacsec/guac) at `a898815`: README, LICENSE (Apache-2.0),
    RELEASES.md, `docker-compose.yml`, `container_files/*.yaml`, `pkg/assembler/graphql/schema/*.graphql`,
    `pkg/cli/store.go`, `pkg/guacrest/openapi.yaml`;
  - [releases](https://github.com/guacsec/guac/releases): v1.1.0, 2026-03-13;
  - [guacsec/guac-docs](https://github.com/guacsec/guac-docs) at `3b9b70e` and [docs.guac.sh](https://docs.guac.sh/);
  - the [OpenSSF TAC README](https://github.com/ossf/tac) at `0d647bf`: Incubating;
  - [openssf.org/projects/guac](https://openssf.org/projects/guac/).
- **Kùzu and its forks:**
  - [kuzudb/kuzu](https://github.com/kuzudb/kuzu): archived, v0.11.3;
  - [LadybugDB/ladybug](https://github.com/LadybugDB/ladybug): v0.23.1, npm `@ladybugdb/core`;
  - [predictable-labs/ryugraph](https://github.com/predictable-labs/ryugraph);
  - [Kineviz/bighorn](https://github.com/Kineviz/bighorn): archived;
  - Kùzu's [SQLite attach docs](https://kuzudb.github.io/docs/extensions/attach/sqlite/).
- **DuckDB:**
  - [duckdb/duckdb](https://github.com/duckdb/duckdb) v2.0.1 and npm `@duckdb/node-api` 2.0.1-r.1;
  - [DuckDB's SQLite extension](https://duckdb.org/docs/2.0/core_extensions/sqlite.html);
  - [cwida/duckpgq-extension](https://github.com/cwida/duckpgq-extension): README and `docs/SQLPGQ_CONFORMANCE.md`.
- **Other stores:**
  - [cozodb/cozo](https://github.com/cozodb/cozo): v0.7.6;
  - [agentflare-ai/sqlite-graph](https://github.com/agentflare-ai/sqlite-graph): v0.1.0-alpha.0;
  - [FalkorDB/falkordblite-ts](https://github.com/FalkorDB/falkordblite-ts);
  - [memgraph/memgraph](https://github.com/memgraph/memgraph): v3.14.0;
  - [neo4j/neo4j](https://github.com/neo4j/neo4j).
- **SQLite and Node:**
  - [SQLite `WITH` clause](https://sqlite.org/lang_with.html);
  - [Node.js v24 `node:sqlite`](https://nodejs.org/docs/latest-v24.x/api/sqlite.html): v24.24.0.
- **GraphQL:** npm `graphql` 17.1.0, `@pothos/core` 4.18.1, `graphql-yoga` 6.2.0, `grafast` 1.3.0;
  [grafast.org](https://grafast.org/).
- **Forges:**
  - GitHub [list pull requests](https://docs.github.com/en/rest/pulls/pulls#list-pull-requests),
    [REST rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api) and
    [commit squashing](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/configuring-commit-squashing-for-pull-requests);
  - GitLab [merge requests API](https://docs.gitlab.com/api/merge_requests/) and
    [commit templates](https://docs.gitlab.com/user/project/merge_requests/commit_templates/).
- **Drawing:** npm `@xyflow/react` 13.1.0 (MIT) and `elkjs` 0.12.2 (EPL-2.0 OR GPL-3.0-or-later).
