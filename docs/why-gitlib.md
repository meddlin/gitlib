# Why gitlib, when you already have a forge

Written 2026-12-16 for the v0.5 milestone. The forge facts below were checked against each vendor's own docs and
pricing pages on that date (sources at the end). Forges change, so check them again before quoting this.

"Isn't that what GitLab is for?" is a fair first question. The short answer:

**A forge is where code lives. gitlib is where knowledge about all your code lives.**

gitlib doesn't host repositories, review merge requests or run CI, and it isn't trying to. It runs beside whichever
forges you use (GitHub, GitLab, Gitea, Forgejo, or none) and keeps one local record of every repository on your
machine: what's in it, what was found in it, and what was known about it at any point in time.

## Questions a forge doesn't answer

These are the questions gitlib is built around, and whether each works today.

| Question | Status |
|---|---|
| Which of my repos, at which commits and tags, include a package affected by CVE-X, and since when? Across GitHub, GitLab and repos that only exist on my machine | Works: the CVE search accepts any of a vulnerability's IDs and says since when (for npm, Python, Cargo, Go, Ruby and Composer lockfiles) |
| For release v2.3, what did we know about its dependencies when it shipped, and what do we know now? | Works: the release report shows what gitlib knew at ship time, what was publicly known then, what is known now and what was learned since |
| Which findings are open across all my repos, and who suppressed which ones, when and why? | Works for dependency, code and infrastructure issues: suppressions are recorded as OpenVEX statements with who, when and why. A secret is one issue across every repo, closed by a rotation status with its own history |
| Which commit, merge request, scan, SBOM and release connect to each other? | v2.0, the first version of the SDLC graph |
| Which running deployments contain an affected package? | v3.0, when builds and deploys are recorded |

## Why hosting a forge isn't enough

### 1. A forge only sees what it hosts

Most people's code is spread out: public work on GitHub, a self-hosted GitLab or Forgejo, client repositories, and
repositories that never leave the laptop. Each forge's security view stops at its own boundary. GitLab's vulnerability
report covers a project or a group. GitHub's security overview covers one organization or enterprise.

gitlib starts from the clones on your machine, so anything you can clone counts, wherever it's hosted. It recognises
the same repository across clones and moves by its first commit, not its path, and it links each clone to its GitHub
or GitLab repository by the forge's numeric ID, so a rename or transfer keeps the link
([`appsec-identities.md`](appsec-identities.md)).

### 2. A forge shows the current state. gitlib keeps what was known when

GitLab's vulnerability report shows the cumulative results of scans of the default branch, and on GitLab.com
vulnerabilities are archived a year after they were last updated. GitHub's security overview says its metrics for a
past period "can change" when viewed at different times, and points to the audit log for compliance. Neither forge
documents a record of which advisories were known for a release at the moment it shipped.

gitlib never changes or deletes what it has recorded. Every fact says which commit it describes and when gitlib
learned it, and every vulnerability match records the advisory database snapshot it used
([`appsec-time-model.md`](appsec-time-model.md)). That's what makes "what did we know when we shipped?" answerable.
It also means an advisory published today shows up on last month's release without rescanning it: about once a
day gitlib re-matches the SBOMs at current tips and tags against the newest databases.

### 3. Forge security features are paid, limited or missing

- **GitLab:** basic SAST, secret detection and container scanning run in every tier. The vulnerability report and the
  dependency list (including its CycloneDX export) are Ultimate only.
- **GitHub:** the dependency graph, SBOM export (SPDX) and Dependabot security updates are free. On private
  repositories, secret scanning and CodeQL code scanning need the paid Secret Protection and Code Security add-ons,
  billed per active committer.
- **Gitea and Forgejo:** their documentation lists no built-in vulnerability scanning or dependency dashboard. You
  can run a scanner in a CI job and read its output there.

gitlib runs open-source scanners on your own machine, in their own container: Syft makes a CycloneDX SBOM for each
scanned commit, and OSV-Scanner matches it against OSV's advisory databases. There's no per-seat price, and the forge's tier
doesn't matter.

### 4. Security is one part of the picture

gitlib already holds more than code: the technologies each repository uses, your notes, search across READMEs,
gitlib's own issues and projects that span repositories, and which open Dependabot pull requests can be merged. Appsec
findings join that same dataset instead of living in a separate tool. v2.0 turns it into one graph you can query,
report on and draw (commit → merge request → scan → SBOM → release), and v3.0 adds builds and deploys to it. A
forge's data stops at its own objects.

### 5. Local-first

gitlib's data is in SQLite files in its app home, on your machine. gitlib needs no account and no cloud service of its
own.
Matching runs offline against advisory snapshots the scan runner keeps. Remote URLs are never stored, because they
can hold credentials, and secret values will never be stored or shown when secret scanning arrives. Appsec has its
own switch: with it off, nothing appsec runs and the rest of gitlib is unchanged.

## What gitlib is not

- **Not a forge.** Keep your forge for hosting, reviews and CI. Appsec only reads from it.
- **Not a replacement for Dependabot or Renovate.** gitlib's Dependabot watch reads Dependabot's pull requests, and
  appsec shows an open one as a fix in progress on the issue it fixes.
- **Not a closed format.** gitlib stores CycloneDX SBOMs and OSV advisories, and records suppressions as OpenVEX
  statements. It exports SBOMs as CycloneDX or SPDX, findings as SARIF, JSON or CSV, and triage as OpenVEX. The
  formats are chosen so data can move between gitlib, forges and other security tools.
- **Not ready for the internet.** gitlib has no login yet. It's meant for your own machine or a LAN you trust, and a
  login comes before it's ever reachable from anywhere else.

## When a forge is enough

If all your code is on one GitLab Ultimate instance, or in one GitHub organization with the security add-ons, and
today's alerts are all you need, gitlib's v1.0 overlaps heavily with what you already have.

gitlib is worth running when one of these is true:

- your code spans several forges, or none;
- you need to know what was known at a past time, not just now;
- you want security joined with the rest of your repository data, on your own machine.

## Other tools people ask about

| Tool | What it does | How gitlib differs |
|---|---|---|
| OWASP Dependency-Track | Analyses SBOMs you upload for each project version | gitlib makes the SBOMs itself, from the default-branch tip and every tag of each watched repository, and keeps their history |
| DefectDojo | Imports reports from many scanners and manages the findings | gitlib runs the scanners itself and ties every result to a commit and a repository lineage |
| OpenSSF GUAC | Builds a queryable graph from SBOMs, attestations and vulnerability data | The closest match to gitlib's planned v2.0 graph, which also covers planning, merge requests and deploys. v2.0 starts by studying it |

All three are servers you run for security alone. gitlib is one local app, and security is one switch in it.

## Where this stands

| Milestone | What it delivers | Status |
|---|---|---|
| v0.5 | Foundation: stable repository identities, the appsec switch and skeleton, and this note | Done with this note. The query layer across gitlib's databases moved to v2.0 |
| v1.0 | Scanning, reporting and SBOMs, every result tied to a commit | Done: watched list, scheduled SBOMs and matching, dependency issues and triage, CVE search, release reports, secrets, code, infrastructure and base images, the SBOM view, SBOM differences and exports, a tested backup and restore, and the LAN beta review. Owner decisions still open: [`appsec-v1-plan.md`](appsec-v1-plan.md), "Open decisions" |
| v2.0 | SDLC graph, first version | Planned |
| v3.0 | Push-to-deploy to Proxmox, with throwaway environments | Planned |
| v4.0 | AI fix generation, tested in throwaway environments and merged only with approval | Planned |
| v5.0 | Automated purple team with digital twins | Planned |

## Sources

Checked 2026-12-16.

- GitLab: [pricing](https://about.gitlab.com/pricing/),
  [application security](https://docs.gitlab.com/user/application_security/),
  [vulnerability report](https://docs.gitlab.com/user/application_security/vulnerability_report/),
  [dependency list](https://docs.gitlab.com/user/application_security/dependency_list/)
- GitHub: [security plans](https://github.com/security/plans),
  [security overview](https://docs.github.com/en/code-security/concepts/security-at-scale/security-overview),
  [exporting an SBOM](https://docs.github.com/en/code-security/how-tos/secure-your-supply-chain/establish-provenance-and-integrity/export-dependencies-as-sbom)
- Gitea: [documentation](https://docs.gitea.com/)
- Forgejo: [documentation](https://forgejo.org/docs/latest/)
