# Install & setup runbook

How to install, run, back up, restore and upgrade gitlib. It covers two places the same
`docker-compose.yml` runs:

- **Local**: your Mac, Docker Desktop. This is where you develop and try things.
- **Homelab ("production")**: a Linux VM, for example on Proxmox. This is the copy you rely on.

The point of the setup is that the two are interchangeable: you build up notes and planning data locally,
take a backup, and restore it into the homelab instance (and back).

Contents: [What runs and where the data lives](#what-runs-and-where-the-data-lives) ·
[Local install](#1-local-install-mac) · [Developing](#2-developing) ·
[Homelab install](#3-homelab-install) · [Backup and restore](#4-backup-and-restore) ·
[Moving data local → homelab](#5-moving-data-local--homelab) · [Upgrades](#6-upgrades-and-rollback) ·
[Day-to-day](#7-day-to-day-operations) · [Troubleshooting](#8-troubleshooting)

## What runs and where the data lives

`docker compose up` starts three containers:

| Service        | What it is                                   | Port (host)                                        |
| -------------- | -------------------------------------------- | -------------------------------------------------- |
| `web`          | The gitlib web app (production build)        | **4000** (`GITLIB_PORT`), on `127.0.0.1` by default |
| `meilisearch`  | Full-text search over names, notes, READMEs  | `127.0.0.1:7711` (`GITLIB_MEILI_PORT`), optional    |
| `agent-worker` | Runs coding agents on issues ([AI agents](#ai-agents-agent-worker)); idle unless AI is on | None (only `web` reaches it) |
| `scan-runner`  | Appsec scanners: Syft, OSV-Scanner, Gitleaks, Opengrep and Trivy ([Appsec scan runner](#appsec-scan-runner-scan-runner)); only with the `appsec` profile | None (only `web` reaches it) |

Another service, `gitlib`, is the CLI in the same image. It is only run on demand (backup, restore, rescans).

| Data                                                                 | Lives in                          | Backed up?           | If lost                                    |
| -------------------------------------------------------------------- | --------------------------------- | -------------------- | ------------------------------------------ |
| Notes, descriptions, favorites (`gitlib.db`)                         | volume `gitlib-data` (`/data`)    | **Yes**              | Gone for good                              |
| Planning issues and projects (`planning.db`)                         | volume `gitlib-data`              | **Yes**              | Gone for good                              |
| Appsec facts (`appsec.db`), once appsec has stored something; kept when appsec is off | volume `gitlib-data` | **Yes** | Gone for good: what gitlib knew when cannot be rebuilt |
| Appsec's secret-hashing key (`appsec-key/secret-hash.key`), once gitlib has scanned for secrets | volume `appsec-key` (`/data/appsec-key`) | **Yes** | Secrets found after a new key are new issues; restore it ([Secret scanning](#secret-scanning)) |
| `config.toml` (scan roots, search settings)                          | volume `gitlib-data`              | **Yes**              | Regenerated with defaults                  |
| Settings-page choices: AI and appsec switches, Ollama server, clone folder (`ai-settings.json`, `appsec-settings.json`, `ollama-connection.json`, `clone-directory.json`) | volume `gitlib-data` | No | Choose them again on the Settings page (each switch falls back to `config.toml`, then off; appsec's data is kept either way) |
| Repo list and detected technologies (also in `gitlib.db`)            | volume `gitlib-data`              | Yes (comes along)    | Rebuilt by **Rescan**                      |
| Search index                                                         | volume `meili-data`               | No (derived)         | Rebuilt automatically / `gitlib reindex`   |
| Your git repositories                                                | `GITLIB_REPOS` on the host        | **No**               | Re-clone from their remotes                |
| Secrets: `.env` (GitHub token, Meilisearch key)                      | `.env` on the host                | **No** (on purpose)  | Re-create; keep copies in a password manager |
| Claude Code and Codex logins of the agent worker                     | volume `agent-home`               | No (on purpose)      | Log in again ([AI agents](#ai-agents-agent-worker)) |
| OSV database snapshots of the scan runner                            | volume `scan-osv-db`              | No (derived)         | Downloaded again when it starts            |
| Scan scratch: per-job copies of a commit, recent job results         | volume `scan-scratch`             | No                   | Nothing; it is emptied on every start      |

Two things to take from the table: **only `gitlib-data` (with `appsec-key`) is irreplaceable**, and **backups
deliberately contain no tokens**, so a stolen or misplaced archive exposes your notes and config but no credentials. It
does hold appsec's secret-hashing key: with it, the keyed hashes of committed secrets in `appsec.db` could be used to
check guesses of a weak secret, so keep archives as private as the repositories they describe.

> The app has **no login**. Anyone who can reach port 4000 can read and change your notes and issues. Keep it on
> your LAN/VPN, or put an authenticating reverse proxy in front of it. Do not port-forward it to the internet.
> With appsec on, they can also read every finding and triage it; the full list is in
> [`docs/appsec-platform.md`](appsec-platform.md), decision 7.

---

## 1. Local install (Mac)

**Prerequisites:** [Docker Desktop](https://www.docker.com/products/docker-desktop/) (running) and git.

```bash
git clone <this-repo-url> gitlib && cd gitlib
cp .env.example .env
```

Edit `.env` if your repositories are not in `~/git` (the default). Point `GITLIB_REPOS` at the directory that contains them:

```bash
GITLIB_REPOS=/Users/you/git        # absolute path to the directory that contains your repos
```

Docker Desktop can only mount folders it is allowed to share. Your home directory is shared by default; for
anything else add it under *Settings → Resources → File sharing*.

Start it:

```bash
docker compose up -d --build
```

The first build takes a few minutes. Then open **<http://localhost:4000>**.

**Check it worked**

```bash
docker compose ps                  # web and meilisearch should both say "healthy"
curl -sI http://localhost:4000 | head -1   # HTTP/1.1 200 OK
```

In the browser the Repositories page should list your repos (it scans on first load; use **Rescan** after adding
more). If a banner says search is falling back to substring matching, Meilisearch is not healthy yet: see
[Troubleshooting](#8-troubleshooting).

**Port 4000 already taken?** Set `GITLIB_PORT=4010` (any free port) in `.env` and run `docker compose up -d`.

## 2. Developing

Run the app from source with hot reload instead of in Docker:

```bash
npm ci
npm run web                        # http://localhost:4000 (fails if 4000 is busy, rather than picking another port)
npm run typecheck && npm test      # what CI runs
```

Things to know:

- **Separate data.** `npm run web` and the `gitlib` CLI use `~/.git-library` on your Mac. The Docker copy uses
  its own volume. They do not share notes or planning issues.
- **Which one to carry to the homelab.** Backups restore cleanly between *Docker* instances. Data from
  `~/.git-library` records your Mac's absolute paths (`/Users/you/git/...`), which do not exist in the
  container (`/home/node/git/...`), so its notes and descriptions would not line up with the homelab's
  repos. If you want to move data between machines, keep that data in the Docker instance.
- **Search while developing natively.** Compose publishes Meilisearch on `127.0.0.1:7711`. Start it with
  `docker compose up -d meilisearch` and run the app with `GITLIB_MEILI_HOST=http://127.0.0.1:7711 npm run web`.
  Without it, search falls back to substring matching.
- **Trying a code change in Docker:** `docker compose up -d --build web`.

## 3. Homelab install

**VM:** Debian 12/13 or Ubuntu 24.04 on Proxmox. 2 vCPU, 2 GB RAM and 20 GB disk is plenty. Use a regular VM.

**1. Install Docker Engine and the Compose plugin**

```bash
curl -fsSL https://get.docker.com | sh
sudo usermod -aG docker "$USER"    # log out and back in afterwards
docker compose version
```

**2. Get the code**

```bash
sudo mkdir -p /opt/gitlib && sudo chown "$USER": /opt/gitlib
git clone <this-repo-url> /opt/gitlib && cd /opt/gitlib
```

Build on the VM rather than shipping an image from your Mac: an Apple Silicon Mac builds `arm64` images, and
the VM is almost certainly `amd64`.

**3. Put your repositories on the VM**

Gitlib only sees repositories that are on disk. Clone them into one directory, or mount a share from your NAS:

```bash
mkdir -p /srv/git && cd /srv/git
git clone <remote> ...             # or rsync from your Mac, or mount NFS/SMB at /srv/git
```

Keep the **same folder layout as on your Mac** (`/srv/git/team/api` where it was `~/git/team/api`): notes and
descriptions are tied to each repo's path *relative to the scan root*.

The container sees this directory through a read-write bind mount as a non-root user (uid 1000). That is what lets
**Clone locally** in the app put repositories here, on the server's disk rather than inside the container, so they
survive `docker compose stop/start`, `down` and rebuilds. Two requirements:

- The directory must exist and be **writable by uid 1000**. The first user on Ubuntu/Debian is uid 1000, so
  `mkdir -p /srv/git` as that user is enough; otherwise run `sudo chown 1000:1000 /srv/git`. If you let Docker create
  a missing directory it is owned by root and cloning fails with `Permission denied`.
- Existing repositories only need to be readable. The image already tells git to trust the mount, so differing file
  owners are fine.

Repositories cloned from the app are owned by uid 1000 on the host.

**4. Configure**

```bash
cp .env.example .env
```

```bash
GITLIB_REPOS=/srv/git
GITLIB_BACKUPS=/srv/gitlib-backups       # somewhere outside the checkout, ideally another disk or an NFS share
GITLIB_BIND=0.0.0.0                      # reachable from the LAN
TZ=America/Chicago
MEILI_ENV=production
GITLIB_MEILI_API_KEY=<output of: openssl rand -hex 24>
GITLIB_GITHUB_TOKEN=<optional, read-only>
GITLIB_GITLAB_TOKEN=<optional, read_api>   # plus GITLIB_GITLAB_URL if self-hosted
```

`GITLIB_BACKUPS` must exist and be writable by uid 1000 (`mkdir -p /srv/gitlib-backups` as your user normally
works, since the first user on Debian/Ubuntu is uid 1000; otherwise `sudo chown 1000:1000 /srv/gitlib-backups`).

**5. Start and check**

```bash
docker compose up -d --build
docker compose ps                         # both "healthy"
curl -sI http://localhost:4000 | head -1
```

Open `http://<vm-ip>:4000` from another machine. If it does not load:

- **"Connection refused" while `curl localhost:4000` works on the VM.** `GITLIB_BIND` is still its default
  `127.0.0.1`, so the port is only published on the VM itself. `docker compose ps` shows `127.0.0.1:4000->4000/tcp`
  instead of `0.0.0.0:4000->4000/tcp`. Fix it and recreate the container (a restart is not enough):

  ```bash
  sed -i 's/^GITLIB_BIND=.*/GITLIB_BIND=0.0.0.0/' .env
  docker compose up -d
  ```

- **Times out.** The VM's firewall is blocking TCP 4000. Allow it from your LAN
  (`sudo ufw allow from 192.168.1.0/24 to any port 4000` on Ubuntu).
- **Wrong address.** Check the VM's current IP with `ip -4 addr`; a DHCP lease can change.

**6. Make it survive reboots.** Containers use `restart: unless-stopped` and Docker starts at boot, so nothing
more is needed. Confirm once with `sudo reboot`, then `docker compose ps`.

**7. Schedule backups and take the first one.** See [Backup and restore](#4-backup-and-restore). Don't skip this.

**Optional: HTTPS and a login.** Put Caddy, Nginx Proxy Manager, Traefik or Authelia in front, and set
`GITLIB_BIND=127.0.0.1` so the proxy is the only way in.

### Go-live checklist

- [ ] `docker compose ps` shows `web` and `meilisearch` healthy
- [ ] The Repositories page lists your repos; opening one shows its README
- [ ] `MEILI_ENV=production` and a key set; search results highlight matches
- [ ] A backup was taken, **verified**, and copied off the VM
- [ ] A cron job or timer runs `scripts/backup.sh`
- [ ] `.env` is stored in your password manager
- [ ] You have done one test restore (into a scratch VM or after the first backup, see below)

### AI agents (agent-worker)

The `agent-worker` container hands GitHub issues to Claude Code, Codex or a local model on the Ollama VM, and opens
a **draft** pull request for each one. The design and its security reasoning are in
[`ai-agent-handoff.md`](ai-agent-handoff.md). The container always runs; it does nothing until AI is turned on in
gitlib and `web` sends it a job. It publishes no port, has no `~/git` mount and none of gitlib's tokens.

**1. A GitHub token for the worker.** Create a fine-grained token limited to the repositories agents may work on,
with **Contents**, **Pull requests** and **Issues** set to read and write. Add it to `.env`:

```bash
GITLIB_AGENT_GITHUB_TOKEN=github_pat_...
```

The worker uses it to clone, push the agent's branch (`agent/<agent>/issue-<number>`) and open the draft PR. The
agent never sees it. **Do not** put `ANTHROPIC_API_KEY` in the worker's environment: with it set, Claude Code bills
the API instead of your subscription, so the worker refuses to start.

**2. Build and start it.**

```bash
docker compose up -d --build agent-worker
docker compose ps agent-worker            # "healthy"
```

After that, every `scripts/deploy.sh` rebuilds it and moves it to the new version with the web app.

**3. Log in to Claude Code** with your subscription account. This opens Claude Code inside the container:

```bash
docker compose exec agent-worker claude
```

Inside it, run `/login`, choose your Claude subscription (not an API key), open the URL it prints on any machine,
and paste the code back. Then quit with `/exit`.

**4. Log in to Codex** with your ChatGPT account. On a headless server use the device-code flow:

```bash
docker compose exec agent-worker codex login --device-auth
```

Open the URL it prints, enter the code, and approve. (`docker compose exec agent-worker codex login` also works if
you can reach the URL it prints.)

**5. Check both logins.**

```bash
docker compose exec agent-worker claude auth status --text
docker compose exec agent-worker codex login status
```

Each agent runs as its own unprivileged user (`agent-claude`, `agent-codex`, `agent-local`), never as the worker,
which runs as root and alone holds the GitHub token. The `claude` and `codex` commands above switch to the agent's
user by themselves, so the logins land where the agents look for them: `/home/agents/claude` and
`/home/agents/codex`. Run them exactly as shown; `docker compose exec --user ...` is not needed.

The logins live in the `agent-home` volume (`/home/agents`), so they survive rebuilds and `docker compose down`, but
not `docker compose down -v`. They are not in gitlib backups on purpose; after a restore onto a new machine, log in
again. To log out: `docker compose exec agent-worker claude auth logout` and
`docker compose exec agent-worker codex logout`.

**Local agent.** Nothing to log in to: the worker points Claude Code at the Ollama VM given by gitlib's settings.
The Ollama VM must accept connections from this VM (`OLLAMA_HOST=0.0.0.0`, and a firewall rule that allows port 11434
only from the gitlib VM).

**Clones** go to the `agent-scratch` volume and are deleted when the job ends. If the worker is killed mid-job, a
leftover clone can be removed with `docker compose exec agent-worker sh -c 'rm -rf /scratch/*'` while no job runs.

### Appsec: turning it on

Appsec (README, "Application security") is off by default. On a homelab VM:

1. In `.env`, set `COMPOSE_PROFILES=appsec` (builds and starts `scan-runner`) and `GITLIB_APPSEC_ENABLED=true`. The
   environment variable locks the switch on, so nobody on the LAN can turn appsec off or on from **Settings**; without
   it, use **Settings > Application security**. `.env.example` lists the runner's optional settings.
2. `scripts/deploy.sh` (or `docker compose up -d --build`). The runner downloads OSV's databases at its first start:
   about 300 MiB, under a minute on a fast line.
3. **Settings > Application security** should show the runner reachable, its scanner versions and "10 of 10
   ecosystems downloaded". The table under [Appsec scan runner](#appsec-scan-runner-scan-runner) explains each status.
4. Add repositories to the watched list ([Appsec watched list](#appsec-watched-list)). The first scan starts within a
   minute.
5. Take a backup: from now on it holds `appsec.db` and the secret-hashing key ([Backup and restore](#4-backup-and-restore)).

**What it stores.** In `appsec.db` (volume `gitlib-data`): the watched list, lineages, refs and releases; one SBOM per
distinct commit content and base image, and every match run with the OSV snapshot it used; advisories as gitlib saw
them; issues, their occurrences (commit, file, line) and every triage statement, merge, split, alias correction and
rotation status with who and when; and a recording of every scan, sync and job. In the `appsec-key` volume: the
secret-hashing key. In `scan-osv-db`: OSV's databases (derived, not backed up).

**What it never stores, shows or logs:** a secret's value, the code around it (its line, the matched text, the commit's
author and message), the code a code or infrastructure finding matched, or a remote's URL (it can hold credentials).
Secrets are kept as keyed hashes. A file whose name contains a secret is shown as "path withheld". One limit: the SBOM
of a tip or tag keeps the file names Syft lists, so a file *named* after a secret could be in a stored SBOM; exports
withhold it.

**No login.** Anyone who can reach the web app can read every finding and change triage. The list of what they can
see and do is the beta's known risk, in [`docs/appsec-platform.md`](appsec-platform.md), decision 7.

### Appsec scan runner (scan-runner)

The `scan-runner` container runs gitlib's security scanners for the appsec feature. It only starts with the `appsec`
Compose profile, and it does nothing until `web` sends it a job. `web` only sends it anything while the appsec switch
is on (README, "Application security"), through the client in `@gitlib/appsec`: scheduled scans, **Scan now**, and
`gitlib appsec scan` (see [Appsec scans](#appsec-scans)). It does five jobs:

- **SBOM**: a CycloneDX SBOM of one commit of a repository, made by [Syft](https://github.com/anchore/syft) from a
  clean copy of that commit (never the working folder: uncommitted files and build output are not in it). The
  repository's own packages (a lockfile's root project, workspace members, packages built from a directory of the
  repository) are marked: they stay in the SBOM but are not matched, because an advisory for a public package of the
  same name is not about them.
- **Match**: [OSV-Scanner](https://github.com/google/osv-scanner) over an SBOM, offline, against OSV database snapshots
  the runner keeps. Every result names the snapshot of each ecosystem it was matched against (SHA-256 of OSV's
  `all.zip` and when it was downloaded), and lists any ecosystem it had no database for as *unchecked*, so "no
  findings" is never confused with "not looked at".
  OSV-Scanner reads a whole database on every run, and npm's is about 214 MiB (230,000 advisories, most of them
  `MAL-` records of malicious packages): 6–7 s per npm match. So for a database of 8 MiB or more the runner gives each
  run its own `all.zip` holding only the advisories that name one of the SBOM's packages, copied byte for byte from
  the snapshot (names compared loosely, so a spelling difference never leaves one out). Findings are the same; a
  match takes about 0.2 s. The runner indexes each such snapshot the first time it is used (about 2.5 s for npm) and
  keeps the indexes of the newest four in memory, which costs it a few hundred MiB more while it runs. The job log
  says how many advisories each run kept; a database it can't index is used whole.
- **Secrets**: [Gitleaks](https://github.com/gitleaks/gitleaks) over a repository's history between commits `web`
  names, unredacted (a redacted secret leaves nothing to hash). The runner hashes each secret with the secret-hashing
  key and sends back the hash and where it is, never the secret, the matched text, the line or the commit's author and
  message. See [Secret scanning](#secret-scanning).
- **Code**: [Opengrep](https://github.com/opengrep/opengrep) over a clean copy of one commit, with the code rules in
  the image (GitLab's SAST rules, see below). It sends back where each rule matched and a fingerprint of the matched
  lines, never the code, Opengrep's message about the match (which can quote it) or the text of Opengrep's errors; and,
  when `web` names the repository's previous code scan, the files renamed since then.
- **Infrastructure**: [Trivy](https://github.com/aquasecurity/trivy)'s configuration checks over a clean copy of one
  commit (offline, with the checks built into the pinned Trivy), gitlib's own Compose rules with Opengrep, and the base
  images the commit's Dockerfiles name. As for code, only where each check failed and a fingerprint of the flagged
  lines come back, never Trivy's message or the lines.
- **Image**: an SBOM of one base image. The runner resolves the image's tag or digest on its registry to the manifest
  for the platform and adds up its size, then, unless `web` already has that digest or it is over the size limit,
  Syft pulls it by digest with its own registry client (no Docker daemon or socket) into the job's folder on the
  scratch volume. Only public images on public registries (a domain name, never an IP address or a name on the Compose
  network), anonymously.

**What the image carries.** `Dockerfile.scan-runner` pins every scanner and the rules:

| What | Pinned by | Licence |
| ---- | --------- | ------- |
| Syft, OSV-Scanner | image digest | Apache-2.0 |
| Gitleaks | image digest | MIT |
| Opengrep v2.1.0 | the SHA-256 GitHub records for the release binary (about 160 MB, downloaded from GitHub when the image is built) | LGPL-2.1 |
| Trivy v0.77.0 | image digest (`ghcr.io/aquasecurity/trivy`). Releases v0.69.4 to v0.69.6 were malicious (CVE-2026-33634): read the release notes and advisories before moving the pin | Apache-2.0; its checks MIT |
| gitlib's Compose rules | in this repository, `apps/scan-runner/rules/compose` | written for gitlib |
| GitLab's SAST rules v2.10.3 | the tag's commit, fetched from gitlab.com when the image is built | MIT, Apache-2.0 (rules ported from gosec), LGPL-3.0 (`rules/lgpl`); licence texts in `/opt/scan-rules/code` |

`apps/scan-runner/rules/select-rules.mjs` picks the rules at build time: only files whose own licence line is MIT,
Apache-2.0 or LGPL-3.0, never `rules/lgpl-cc` (the Commons Clause), `rules/gitlab` (GitLab's paid-edition licence) or
the GPL-2.0 rules ported from flawfinder, and never a rule about hard-coded secrets (CWE-798, CWE-259, CWE-321). It
writes `/opt/scan-rules/index.json`, which maps each rule id to its file, licence and the stable ids GitLab's mapping
files give it. The build log says how many it kept (`Rules: 413 code rules …`).

To **upgrade Trivy**, take the new tag's digest from `ghcr.io/aquasecurity/trivy` or `docker.io/aquasec/trivy` (`docker
buildx imagetools inspect ghcr.io/aquasecurity/trivy:<version>`) and replace tag and digest together. Its checks
change with it: a check Trivy renames keeps its issues through a rule alias when its namespace (`builtin.dockerfile.DS002`)
stays the same.

**Network.** The runner reaches out for OSV's databases (`osv-vulnerabilities.storage.googleapis.com`) and, for base
images, the registries Dockerfiles name (Docker Hub is `registry-1.docker.io` and `auth.docker.io`, then the CDN it
redirects layers to). It never needs Docker. Code and configuration scans are offline.

**After an upgrade** of the runner image (a new Syft, Opengrep or Trivy, or new code or Compose rules), the next scan
pass scans each watched repository's default-branch tip again; `gitlib appsec scan` prints "scanning again: …" with
what changed, and the scan's recording keeps it as `rescan`. Tags keep the scans they had, so release reports read as
before; `gitlib appsec scan --rescan` (or **Rescan tags** on the repository's Security tab) scans them again too.
Secret scanning is not repeated: Gitleaks only scans commits new since the last scan.

To **upgrade Opengrep**, change the version and both digests in the Dockerfile (the command is in the comment above
them); prefer a release that has been out for a couple of weeks. To **upgrade the rules**, put the new tag and its
commit in the `ADD` and `RUN` lines of the `rules` stage. A rules upgrade that renames rules is handled by rule aliases
([Appsec issues and triage](#appsec-issues-and-triage)). If GitHub downloads are slow from the build machine (they have
been from the GitLab runners' network), the build waits on the Opengrep binary; nothing else needs GitHub.

**1. Turn on the profile.** Add this to `.env`:

```bash
COMPOSE_PROFILES=appsec
```

With it set, `docker compose up -d` also starts `scan-runner`, and `docker compose ps` lists it. (For a one-off without
editing `.env`: `docker compose --profile appsec up -d --build scan-runner`.)

**2. Build and start it.**

```bash
docker compose up -d --build scan-runner
docker compose ps scan-runner             # "healthy"
```

Or run `scripts/deploy.sh`, which builds and starts it whenever the profile is on.

**3. Check it.** This prints the scanner versions and each ecosystem's snapshot:

```bash
docker compose exec scan-runner node -e "fetch('http://127.0.0.1:4200/health').then(r=>r.json()).then(j=>console.log(JSON.stringify(j,null,2)))"
```

On its first start the runner downloads OSV's database for the ecosystems in `GITLIB_SCAN_OSV_ECOSYSTEMS` (by default
Go, Hex, Maven, NuGet, Packagist, Pub, PyPI, RubyGems, crates.io and npm: about 310 MB, most of it npm). Until a
snapshot has arrived, `database` is `null` for that ecosystem. Other ecosystems are downloaded the first time an SBOM
needs them (for example GitHub Actions, for the actions a repository's workflows use).

OSV-Scanner (2.7.1, and 2.8.0 too) can't compare GitHub Actions versions: as soon as an action a workflow uses has an
advisory, it crashes with `panic: unsupported ecosystem GitHub Actions`. The runner then runs it again without that
database, so the other ecosystems are still matched, and lists GitHub Actions under **Not checked** with that reason.
The job log says `crashed on GitHub Actions ("unsupported ecosystem"); running it again without that database`.

**4. See it from gitlib.** With appsec on, **Settings > Application security** has a **Scan runner** line under the
switch. It asks the runner when the page opens, and again on **Check again**:

| It says | Meaning and fix |
| ------- | --------------- |
| **Reachable** at `http://scan-runner:4200`, with the Syft, OSV-Scanner, Opengrep, Trivy, Gitleaks and git versions | Ready. Below it: how many ecosystems have an OSV database, the job running, if any, the code and Compose rules (`gitlab-sast-rules v2.10.3 (413 rules)`) and the secret-hashing key's id ("the runner reads the same key") |
| **The scan runner was built before code scanning** (or **infrastructure scanning**) | The runner image is older than this gitlib. Rebuild it (`scripts/deploy.sh`, or `docker compose up -d --build scan-runner`). Until then SBOM scans work and the others are recorded as failed |
| A yellow line **This scan runner was built before secret scanning** | The runner's image predates Gitleaks: `docker compose up -d --build scan-runner`. Until then secret scans are skipped (and say so); SBOM scans work |
| A yellow line **Secret scans will fail: …** | The runner cannot read gitlib's key, or reads another one. See [Secret scanning](#secret-scanning), "The key" |
| A yellow list under **Reachable** | Something keeps some scans from working: a tool that does not run (rebuild the image), an ecosystem whose database could not be downloaded (the runner needs outbound HTTPS to `osv-vulnerabilities.storage.googleapis.com`; it retries hourly), or ecosystems still downloading after the first start. Packages of an ecosystem without a database are reported as *unchecked*, never as clean |
| **Not reachable** … `(ENOTFOUND)` or `(EAI_AGAIN)` | The runner is not running, so its name does not resolve. Set `COMPOSE_PROFILES=appsec` in `.env` and run `docker compose up -d --build scan-runner` |
| **Not reachable** … `(ECONNREFUSED)` or `no answer within 10 seconds` | The container exists but does not answer: it is starting, or crashing. `docker compose ps scan-runner`, then `docker compose logs --tail 50 scan-runner` |
| **Not reachable** … `GITLIB_SCAN_RUNNER_URL must be …` | `GITLIB_SCAN_RUNNER_URL` in `.env` is not an `http://` address. Leave it blank unless the runner runs somewhere else |

With appsec off there is no Scan runner line, and `web` never contacts the runner (its status request answers 404).

**Upgrades.** While `COMPOSE_PROFILES` has `appsec`, `scripts/deploy.sh` rebuilds the runner with every deploy and
moves it to the new version once the new web app is healthy, so both use the same contract
(`packages/appsec/src/scan-runner/contract.ts`). If only the runner's build fails, the deploy still succeeds and warns:
the runner keeps its previous image, which may not work with the new web app. Without the profile the deploy leaves
the runner alone. See [Upgrades and rollback](#6-upgrades-and-rollback).

**What it can reach.** The repositories, read-only, at `/repos` (the same `GITLIB_REPOS` folder `web` mounts), and the
secret-hashing key, read-only, at `/appsec-key` (the `appsec-key` volume; nothing else of `/data`). No gitlib tokens,
no Docker socket, no published port. It runs as its own user (uid 10001, not the uid that owns your
repositories) with every capability dropped, `no-new-privileges` and a read-only root filesystem. It needs outbound
HTTPS to `osv-vulnerabilities.storage.googleapis.com` for the snapshots. The repositories must be readable by other
users (the usual `umask 022`); a repository only its owner can read fails with "Permission denied". git's "dubious
ownership" check stays on: the runner allows exactly the one repository a job names, never all of them.

**What it stores.** Neither volume is part of gitlib backups: snapshots are downloaded again, and the scratch volume is
disposable. The results themselves are kept by `web`.

| Volume (path)             | What                                                                                                                                                        | Kept                                                                     |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `scan-osv-db` (`/osv-db`) | `state.json`: per ecosystem, the current snapshot (SHA-256, size, download time, newest change-feed entry it includes) and the last check. `blobs/<sha256>.zip`: the snapshot files. | A snapshot until a newer one replaces it and no running match uses it |
| `scan-scratch` (`/scratch`) | `jobs/<jobId>/`: the clean copy of a commit, or a secrets job's scratch repository, while its job runs. `results/<jobId>.json`: finished jobs' results until `web` fetches them (a secrets result holds hashes only; Gitleaks' own report is never written to disk). | The copy is deleted when its job ends, also on failure; the last 100 results; all of it is emptied when the runner starts |

**How snapshots are refreshed.** At most once a day per ecosystem the runner reads the first line of OSV's change
feed (`<ecosystem>/modified_id.csv`). Only if its newest entry moved since the current snapshot was taken does it
download `all.zip` again; the new file becomes the snapshot for the *next* match, while a match already running keeps
the one it started with. A failed download is retried after an hour, and the old snapshot stays in use meanwhile.

**Settings** (all optional, in `.env`; blank means the default):

| Variable                          | Default        | What it does                                                                                       |
| --------------------------------- | -------------- | -------------------------------------------------------------------------------------------------- |
| `GITLIB_SCAN_OSV_ECOSYSTEMS`      | the list above | Comma-separated OSV ecosystem names to download at start and keep fresh; `none` = only on demand    |
| `GITLIB_SCAN_OSV_REFRESH_HOURS`   | `24`           | Hours between change-feed checks; values under 24 count as 24; `0` = never re-check, only fill gaps |
| `GITLIB_SCAN_JOB_TIMEOUT_SECONDS` | `900`          | Time limit per job (a job may ask for its own, up to 3600)                                          |
| `GITLIB_SCAN_MAX_OUTPUT_MB`       | `64`           | Most a scanner may print (the SBOM, OSV-Scanner's or Gitleaks' report) before the job fails         |
| `GITLIB_SCAN_MAX_COPY_MB`         | `2048`         | Largest commit, unpacked, the runner will copy                                                      |
| `GITLIB_SCAN_RUNNER_URL`          | `http://scan-runner:4200` | Read by `web`, not the runner: where it reaches the runner. Only change it if the runner runs elsewhere |
| `GITLIB_SCAN_REPOS_DIR`           | `/home/node/git` | Read by `web` and the CLI, not the runner: where they see the folder the runner reads at `/repos`. Only for running gitlib outside its container (development) |

**Upgrading a scanner.** The scanner binaries come from their official images, pinned by digest in
`Dockerfile.scan-runner` (Dependabot proposes bumps). Change tag and digest together, taking the digest from the
official registry (`docker buildx imagetools inspect ghcr.io/anchore/syft:vX.Y.Z`), then deploy as usual (or
`docker compose up -d --build scan-runner` for just the runner). Results name the scanner version that made them.

**Starting over.** `docker compose rm -sf scan-runner && docker volume rm gitlib_scan-osv-db gitlib_scan-scratch`, then
start it again; the snapshots are downloaded afresh.

---

## 4. Backup and restore

### What a backup is

`scripts/backup.sh` writes one file: `backups/gitlib-backup-<UTC timestamp>.tar.gz`. Inside it:

| File            | Contents                                                                              |
| --------------- | ------------------------------------------------------------------------------------- |
| `config.toml`   | Scan roots, search settings                                                           |
| `gitlib.db`     | Notes, descriptions, favorites (plus the rebuildable repo list)                       |
| `planning.db`   | Planning issues and projects                                                          |
| `appsec.db`     | Appsec's recorded facts. Only there once appsec has stored something; backed up whether appsec is on or off |
| `appsec-key/secret-hash.key` | Appsec's secret-hashing key. Only there once gitlib has scanned for secrets; restored as `0600` (`0640` in the `appsec-key` volume's folder) |
| `manifest.json` | Time, host, row counts, schema version, and a SHA-256 for every file                  |

How it stays trustworthy:

- **Safe while the app runs.** Databases are copied with SQLite's `VACUUM INTO`, which produces a consistent
  snapshot even if someone is saving a note at that moment. No downtime.
- **Read back before it counts.** Every new archive is unpacked and checked (checksums, SQLite integrity)
  before the file is put in place. A half-written archive never appears under the final name.
- **Private.** Archives are mode `0600` and hold no tokens. They do hold appsec's secret-hashing key (see the table
  above): keep them as private as your repositories.
- **Never overwrites.** Each backup has its own timestamped name; old ones are pruned only by the retention
  setting below.

### Take a backup

```bash
scripts/backup.sh
```

```
Backed up /data to /backups/gitlib-backup-20261102T031500Z.tar.gz (1.1 MiB).
  created   2026-11-02T03:15:00.123Z on 4f1c0a9b2d3e (gitlib 0.1.0)
  files     config.toml, gitlib.db, planning.db, appsec.db, appsec-key/secret-hash.key
  contents  42 repos, 5 notes, 12 descriptions, 3 favorites, 9 issues, 2 projects, 219 recordings
```

Without appsec, `files` lists only the first three. `recordings` counts appsec's scans, syncs and triage.

It keeps the newest 14 archives in that directory (`GITLIB_BACKUP_KEEP=30 scripts/backup.sh` to change).

### Schedule it (homelab)

Daily at 03:15 with cron, as the user that runs Docker:

```bash
crontab -e
```

```cron
15 3 * * * cd /opt/gitlib && ./scripts/backup.sh >> "$HOME/gitlib-backup.log" 2>&1
```

### Keep a copy somewhere else

A backup on the same disk as the data protects against mistakes, not against the disk (or VM) dying. Pick one:

```bash
# push to a NAS (no --delete, so the NAS keeps what the VM has pruned)
rsync -a /srv/gitlib-backups/ nas:/volume1/backups/gitlib/
```

or point `GITLIB_BACKUPS` straight at an NFS mount, or let Proxmox take VM backups (*Datacenter → Backup*) as a
second layer. Add the rsync line to the same cron entry, after `backup.sh`.

### Check a backup (do this occasionally)

```bash
docker compose run --rm --no-deps gitlib backup verify /backups/gitlib-backup-20261102T031500Z.tar.gz
```

This re-checks every checksum and SQLite integrity, and tells you the row counts it holds, without touching
live data. A backup you have never restored is a hope, so once in a while run a real drill: restore it into a
scratch VM or onto your Mac and open the app.

### Restore

```bash
scripts/restore.sh backups/gitlib-backup-20261102T031500Z.tar.gz
```

What it does, in order:

1. **Verifies** the archive and prints what is in it. A corrupt, edited or foreign file is refused here.
2. **Asks you to confirm** (`-y` skips this).
3. **Stops the web app** so nothing writes while files are swapped.
4. **Saves what is there now** as `pre-restore-<timestamp>.tar.gz` next to your other backups.
5. **Replaces** `config.toml`, `gitlib.db`, `planning.db` and, when the backup has them, `appsec.db` and appsec's
   secret-hashing key, clearing any stale SQLite journal files first. The key is written as a new file in the
   `appsec-key` volume, so it keeps the volume's group and the scan runner can read it. A backup taken before appsec stored anything has no `appsec.db`; restoring it
   leaves the current `appsec.db` as it is (it says so), because appsec never deletes what it has recorded except
   through its own recorded purge. It is in the `pre-restore-*` copy either way.
6. **Starts the web app again.** On its first page load it rescans and rebuilds the search index.

The archive can be anywhere on the host, not only in `backups/`.

**Undo a restore:** the `pre-restore-*.tar.gz` file is a normal backup, so restoring it puts things back as
they were:

```bash
ls backups/pre-restore-*
scripts/restore.sh backups/pre-restore-20261102T040000Z.tar.gz
```

Retention (`--keep`) only prunes `gitlib-backup-*` files, so `pre-restore-*` copies stay until you delete them.

### Check appsec after a restore

With appsec on, check that its data and the secret-hashing key came back together:

```bash
docker compose exec web gitlib appsec secret-key        # the key's id, marked "(this one)", no "missing" or "another key"
docker compose exec web gitlib appsec watch list        # the watched repositories, with their tags and releases
docker compose exec web gitlib appsec issues list <repo> --all   # issues, suppressions, rotation statuses
```

If `secret-key` says the key is missing, or that secrets were hashed with another key, the archive's key was not
restored: restore the same archive again (never `secret-key --new`, which makes every secret a new issue). If the next
scan says `The scan runner may not read the secret-hashing key`, see the table in [Secret scanning](#secret-scanning).

### Restore on a brand-new machine (disaster recovery)

1. Do [Homelab install](#3-homelab-install) steps 1–4 (Docker, code, repos, `.env` from your password manager).
   With appsec, `.env` needs `COMPOSE_PROFILES=appsec`, and `GITLIB_APPSEC_ENABLED=true` if you turned appsec on in
   **Settings** before: Settings-page choices are not in backups.
2. Copy the newest archive from your off-VM copy into `GITLIB_BACKUPS`.
3. `docker compose up -d --build`, then `scripts/restore.sh <archive>`, before you watch a repository or press
   **Scan now**: a secret scan on the empty install would make a new key, and the restore would then replace it.
4. Open the app and press **Rescan**. With appsec, [check it](#check-appsec-after-a-restore).

Tested end to end on 2026-12-18 with appsec on: backup, every volume deleted, these steps, then the same issues,
suppressions, merges, alias corrections, rotation statuses (backdated ones too), ship times and key, and a secret
committed again after the restore joined its old issue.

### Refusals you may see

| Message                                                                  | Meaning and fix                                                                                      |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| `planning.db is at schema version N, newer than this gitlib understands` | The backup came from a newer gitlib. Update this machine (`git pull && scripts/deploy.sh`) and retry. |
| `appsec.db is at schema version N, newer than this gitlib understands`   | Shown by appsec after a restore, not by the restore itself: the backup came from a newer gitlib. Update this machine. |
| `does not match its checksum`                                            | The file was modified or damaged in transit. Re-copy it, or use an earlier backup.                    |
| `Nothing to back up ... missing ...`                                     | The data volume is empty or `GITLIB_HOME` points elsewhere. Make sure the app has been opened once.   |
| `The archive contains unexpected entries`                                | Not a gitlib backup. Restore only archives made by `scripts/backup.sh`.                               |

### Without Docker

The same commands exist in the CLI, for an install that runs from source (data in `~/.git-library`):

```bash
npm run gitlib -- backup create ~/gitlib-backups --keep 14
npm run gitlib -- backup verify ~/gitlib-backups/gitlib-backup-....tar.gz
npm run gitlib -- backup restore ~/gitlib-backups/gitlib-backup-....tar.gz --yes   # stop the web app first
```

`restore` without `--yes` only verifies and describes the archive.

### What is *not* covered

- **Your repositories.** They are checkouts of remotes; back up what is not pushed the way you normally would.
- **Secrets.** `.env` holds your GitHub token and Meilisearch key. Keep it in a password manager.
- **The search index.** It is rebuilt from the scan.
- **A raw copy of the volume** (`docker run --rm -v gitlib_gitlib-data:/data -v "$PWD":/b busybox tar czf /b/volume.tgz -C /data .`)
  also works as a last-resort, but it is not checksummed or schema-checked, and it can catch a database mid-write.

---

## 5. Moving data local → homelab

The workflow this setup was built for. Do it as often as you like; each restore overwrites the homelab's
data with the backup (and saves what it replaced).

1. **Mac:** `scripts/backup.sh`
2. **Copy:** `scp backups/gitlib-backup-<stamp>.tar.gz you@homelab:/srv/gitlib-backups/`
3. **Homelab:** make sure it runs the **same or newer** gitlib than the Mac:
   `cd /opt/gitlib && git pull && scripts/deploy.sh`
4. **Homelab:** `scripts/restore.sh /srv/gitlib-backups/gitlib-backup-<stamp>.tar.gz`
5. Open the homelab app and press **Rescan**.

Checks that save grief:

- **Direction matters.** Restoring *homelab → Mac* works the same way. What does not work is restoring a
  backup from a **newer** gitlib into an older one (it is refused, by design, to protect planning data).
- **Same repo layout** on both sides ([Homelab install](#3-homelab-install) step 3). A repo that is missing on
  the target is listed as missing and keeps its notes; they reappear when the repo does.
- **`config.toml` travels with the data.** It contains only scan roots (`~/git`, which is `/home/node/git` in
  the container on both ends). Search host and key come from `.env` and are not overwritten.
- **If the homelab already has data you care about**, back it up first (`scripts/backup.sh` there). Restore also
  saves a `pre-restore-*` copy, but an explicit backup is easier to find.
- It is a **replace, not a merge**. Don't edit on both machines between restores.

---

## 6. Upgrades and rollback

On the server, every update is the same two commands:

```bash
cd /opt/gitlib
git pull && scripts/deploy.sh
```

`scripts/deploy.sh` deploys whatever is checked out, in this order:

1. **Checks everything before changing anything**, and lists every problem it finds with the fix: the checkout
   (merge conflicts, uncommitted changes, behind the remote), **git credentials** (it fetches from the remote with
   password prompts turned off, which is what the next `git pull` needs), Docker and your access to it, `.env`
   (Meilisearch key, the repositories and backups folders and their permissions, settings new in `.env.example`),
   the GitHub/GitLab tokens, and free disk space. It also says what changed since the last deploy.
2. **Backs up the data** with `scripts/backup.sh`. If that fails the deploy stops, because a database migration
   cannot be undone without a backup.
3. **Builds the new images while the current version keeps serving**, so a build that fails costs no downtime: `web`,
   then `agent-worker`, then `scan-runner` if `COMPOSE_PROFILES` has `appsec`, one at a time. It also pulls the pinned
   Meilisearch image. Every container image, Node base images included, is pinned by `@sha256:` digest, so a deploy
   gets exactly the image the repository names; a newer Node or Meilisearch release (security fixes included) arrives
   as a Dependabot pull request that changes tag and digest together. If `web` does not build, the deploy stops. If
   `agent-worker` or `scan-runner` does not, the deploy warns (with the cause and the fix) and carries on: that
   container keeps its previous image, which may not work with the new web app, and one that never had an image is
   not started. Those two are optional parts of gitlib, so a problem with one of them does not hold back the web app.
4. **Stops the web app.**
5. **Applies database migrations** (`gitlib migrate`) and reports the planning schema version.
6. **Starts the app** (`web` and Meilisearch) with `docker compose up -d`, which also applies changes to
   `docker-compose.yml` and `.env`.
7. **Waits until the app reports healthy** (up to 180 s), checks that the port answers, and says whether the AI
   features are on (`gitlib ai status`). When no AI setting exists anywhere it warns; see
   [AI is off after an upgrade](#ai-is-off-after-an-upgrade).
8. **Moves `agent-worker` and `scan-runner` to the new version.** Only now, so that if the new web app fails and the
   previous one is started again, they stay on the version that goes with it. A container that does not start is a
   warning, not a failed deploy. With appsec on (`gitlib appsec status`) it then checks that the scan runner is
   running, and warns if not; see [The scan runner isn't running](#the-scan-runner-isnt-running).
9. **Tidies up**: keeps the image that was running before as `gitlib-web:previous`, removes the one before that,
   and records the deployed commit in `logs/.last-deploy`, so the next run can list what's new. (Step 8 already
   removed the images `agent-worker` and `scan-runner` ran before.)

Without the `appsec` profile the deploy neither builds nor starts `scan-runner`, and leaves a runner container from
earlier alone.

| Option          | Use it when                                                                                     |
| --------------- | ----------------------------------------------------------------------------------------------- |
| `--check`       | You want to know whether a deploy would work (after setting up credentials, editing `.env`). Changes nothing. |
| `--offline`     | The VM has no internet right now. Skips the git remote and token checks and pulling images.    |
| `--skip-backup` | A backup cannot be taken and you accept the risk.                                              |
| `--no-cache`    | A build behaves strangely (e.g. after an interrupted one): rebuild every layer.                 |

`GITLIB_DEPLOY_HEALTH_TIMEOUT=300 scripts/deploy.sh` waits longer for a slow start.

**Logs.** Every run writes `logs/deploy-<UTC time>.log` with each command and its full output, and
`logs/deploy-latest.log` points at the newest. Every error message ends with the log's path. To watch a long build:
`tail -f logs/deploy-latest.log`. The newest 20 logs are kept.

### AI is off after an upgrade

The AI features (the **Ask** panel, the Ollama section of Settings, the Dependabot notes) have one main switch, and it
is **off unless something turns it on**. An install from before the switch existed therefore loses them, and
`scripts/deploy.sh` ends with a warning like:

```text
! AI features are off: there is no AI setting yet, and it now defaults to off.
```

It is only a warning; the deploy has succeeded. Turn AI on in one of these, the first one set wins:

1. `GITLIB_AI_ENABLED=true` in `.env`, then `docker compose up -d` (or the next deploy). Settings then shows the
   switch locked.
2. **Settings > AI** in the web app. Applies at once, no restart.
3. `[ai]` / `enabled = true` in `config.toml` (in the `gitlib-data` volume), then `docker compose restart web`.

To keep AI off and stop the warning, set `[ai] enabled = false` in `config.toml`. Check what is in effect with
`docker compose run --rm gitlib ai status`. With AI on, `[ollama] enabled = false` still turns off just the model
server. See the README's "AI features".

### The scan runner isn't running

With appsec on, appsec's scans need the `scan-runner` container ([Appsec scan runner](#appsec-scan-runner-scan-runner)),
which only starts with the `appsec` Compose profile. When appsec is on and the runner is not running, the deploy ends
with one of these warnings (only a warning; the deploy has succeeded):

```text
! Appsec is on, but the scan runner isn't running, so scans can't run.
```

`COMPOSE_PROFILES` in `.env` does not include `appsec`. Add `COMPOSE_PROFILES=appsec` to `.env`, then
`docker compose up -d --build scan-runner`.

```text
! Appsec is on and COMPOSE_PROFILES has appsec, but the scan runner isn't running (exited).
! Appsec is on, but the scan runner's health check fails, so scans can't run.
```

The profile is on, but the container stopped, could not be built, or does not answer. If the deploy could not build
it, the warning in its step 3 says why. `docker compose up -d --build scan-runner` starts it; if it stops again,
`docker compose logs --tail 50 scan-runner` says why (a common one: running the image as root, which the runner
refuses).

If you do not want scans, turn appsec off instead (Settings > Application security); with appsec off the deploy says
nothing about the runner. **Settings > Application security** shows the same status at any time.

### Git credentials on the server

The check passes when git can fetch without anyone typing a password. A public repository over HTTPS needs
nothing. For a private one, a read-only **deploy key** is the simplest setup:

```bash
ssh-keygen -t ed25519 -C "gitlib deploy on $(hostname)"   # Enter for no passphrase (or load it into ssh-agent)
cat ~/.ssh/id_ed25519.pub                                   # GitHub: repository > Settings > Deploy keys > Add
git remote set-url origin git@github.com:<owner>/<repo>.git
ssh -T git@github.com                                       # compare the fingerprint with GitHub's, answer yes once
scripts/deploy.sh --check
```

To stay on HTTPS instead, create a fine-grained token with read-only **Contents** access to the repository, run
`git config --global credential.helper store`, then `git pull` once and enter the token as the password. Git keeps
it in `~/.git-credentials`, readable only by you. When something is missing, the check says which case you are in
(no key, key rejected, unknown host key, expired token, no network) and what to run.

### When a deploy fails

The failure message says what went wrong, the likely cause and fix, the last lines of output, whether the app is
still up, and where the full log is.

| Fails during              | The app                                                                                            |
| ------------------------- | -------------------------------------------------------------------------------------------------- |
| Checks, backup, build     | Keeps running the old version. Nothing was changed.                                                |
| Migrations                | The previous version is started again. Each migration runs in a transaction, so a failed one leaves no trace. |
| Start or health check     | If this deploy did not change the database schema, the previous version is started again automatically. If it did, the new version is left as it is (older code refuses an upgraded database) and the message gives the commands to go back. |

Then fix the cause and run `scripts/deploy.sh` again. In every row above, `agent-worker` and `scan-runner` still run
the version from before the deploy: they only move once the new web app is healthy. A failed build or start of one of
those two does not fail the deploy; it ends with a warning (step 3 or 8 above).

### Going back to an older version

Planning data has a versioned schema, and a release can upgrade it. That is a one-way door: an **older build refuses
to open a database written by a newer one**. Going back is therefore one of two cases.

**The schema did not change** (the usual case). Check out the older commit and deploy it:

```bash
cat logs/.last-deploy                    # the commit deployed last; git log shows the ones before it
git checkout <commit>
scripts/deploy.sh
```

**The schema did change.** The deploy above stops at the migrations step with "newer than this gitlib understands"
and starts the newer version again, so nothing is lost. To really go back, restore the backup taken just before the
upgrade (`deploy.sh` printed its name; it is the newest `gitlib-backup-*` from before that deploy). Anything saved
since that backup is lost:

```bash
git checkout <commit>
docker compose build web                 # the older code; the newer version keeps running meanwhile
scripts/restore.sh /srv/gitlib-backups/gitlib-backup-<before the upgrade>.tar.gz   # stops, restores, starts the older code
scripts/deploy.sh                        # confirms it is healthy and records the deployed commit
```

Either way the checkout is now not on a branch, so `git pull` does not work until you return to it:
`git checkout main && git pull && scripts/deploy.sh`.

Meilisearch version bumps (the pinned `getmeili/meilisearch` image in `docker-compose.yml`) migrate the search index
in place. If that ever fails, the index is derived and safe to throw away: see [Troubleshooting](#8-troubleshooting).

## 7. Day-to-day operations

```bash
docker compose ps                         # status and health
docker compose logs -f web                # follow the app log
docker compose restart web
docker compose stop                       # stop everything, keep data
docker compose exec web gitlib scan       # rescan repos from the CLI
docker compose exec web gitlib reindex    # rebuild the search index
docker compose run --rm gitlib list       # one-off CLI command
docker compose logs -f agent-worker       # the agent worker
```

**Danger:** `docker compose down -v` deletes the volumes, which is your data. `docker compose down` (no `-v`) is safe.

### Appsec watched list

With appsec on, the repositories appsec watches are on the **Security** page; add them from the repository list
(**Local** tab, **Watch for security…**). The same from the CLI (README, "Watched repositories"):

```bash
docker compose exec web gitlib appsec watch add <repo>...   # as `gitlib list` names them
docker compose exec web gitlib appsec watch list            # rescans, follows moved repos, lists
docker compose exec web gitlib appsec watch remove <repo>
docker compose exec web gitlib appsec releases <repo>
```

What the Security page (or `watch list`) can say about a watched repository, and what to do:

| It says | Meaning and fix |
| ------- | --------------- |
| **can't be scanned:** it is a shallow clone | Cloned with `--depth`, so its first commit is unknown. In the repository on the host: `git fetch --unshallow`, then **Sync now** |
| **can't be scanned:** it has no default branch | No remote names a default branch (`refs/remotes/<remote>/HEAD`), and there is no `main` or `master`. For a clone, `git remote set-head origin --auto` records origin's. A local-only repository needs a `main` (or `master`) branch |
| **The scanned tip, origin/main @ …, is behind:** gitlab/main has N commits it lacks | appsec follows the newest remote default branch, but this one has commits the scanned tip lacks. Usually the remotes have diverged (origin's is followed then), or the commits are only on your local `main`. Fetch the remote that is behind, or push, then **Sync now**. A remote whose `HEAD` isn't recorded is not looked at: `git remote set-head <remote> --auto` |
| **can't be scanned:** it has no commits yet | Commit something, then **Sync now** |
| **Not found** at its old path | It moved or was deleted. After a move gitlib follows it on the next rescan, unless two clones could be the one that moved. Then run `gitlib appsec watch relink <old path> <new path>` |
| No GitHub or GitLab repository listed | The remote is on another host, the forge did not answer (the page says so under **Sync now**), or the repository is private and `GITLIB_GITHUB_TOKEN` / `GITLIB_GITLAB_TOKEN` is not set. A forge that answers "not found" removes the link |

Removing a repository from the list keeps everything recorded about it; adding it again picks that up. With appsec
off, every `gitlib appsec` command except `status` refuses and the Security page does not exist.

### Appsec scans

With appsec on, `web` scans each watched repository's default-branch tip and every tag through the scan runner (README,
"Scanning"). It needs the runner running ([Appsec scan runner](#appsec-scan-runner-scan-runner)).

**The schedule.** The web server starts it at boot, and only while appsec is on (turning appsec on in Settings starts
it, turning it off stops it). It looks at the clock every minute:

| What                                                     | When                                                                                     |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Scan pass over every watched repository                  | 6 hours after the last scheduled pass that ran to its end                                |
| Scan pass over repositories watched but never scanned    | At the next minute                                                                       |
| Re-match of SBOMs at current tips and tags               | Once one was last matched more than a day ago; it then takes every one older than 18 hours |
| After the runner could not be reached                    | 30 minutes later                                                                         |

Each pass first syncs the watched list (as **Sync now** does, never at the same time as one), then for each repository
scans the commits its tip and tags point at that have no SBOM, no code scan or no infrastructure scan yet, at most 20 per
pass (tip first, then the newest tags): the SBOM job, the code job and the infrastructure job, and matches each new
SBOM. Each code and infrastructure job is compared with the repository's previous one, so files renamed in between are
followed. At the end of the pass, the base images the tips and tags name are looked up and SBOMed (below).

**Base images.** At most 10 image references per pass, the tips' first. A tag is looked up at most once a day; a
digest pinned in a Dockerfile once; an image digest gitlib has an SBOM of is never pulled again; an image over
`GITLIB_SCAN_MAX_IMAGE_MB` (1024) is looked up but not pulled. The platform is `GITLIB_SCAN_IMAGE_PLATFORM`
(`linux/amd64`) unless the `FROM` names its own. Both are read by `web` (and the CLI). One process at a time pulls
images: the CLI and the web server share a lease on `images`. New image SBOMs are matched at once and re-matched daily
with the commits' SBOMs. Whether something is due is read from `appsec.db`, so a restart neither repeats nor
skips a pass. A pass started by the schedule is recorded as `job:scan`; one started with **Scan now** or the CLI as
`user:web` or `user:cli`.

**Scan now and the CLI.** **Scan now** on the Security page scans every watched repository; on a repository's
Security tab, that one. It runs in the background and the page follows it. From the CLI (in the `web` container, which
reaches the runner):

```bash
docker compose exec web gitlib appsec scan [repo]           # scan now, printing each commit and match as it goes
docker compose exec web gitlib appsec results <repo> [--json] # each tip and tag: SBOM, match run, vulnerable packages
docker compose exec web gitlib appsec rematch               # match every current SBOM again now
```

`gitlib appsec scan` exits 1 when a commit failed or the runner could not be reached. Two scans of one repository never
overlap: the CLI and the web server share a lease per repository in `appsec.db` (it lapses 15 minutes after its holder
stops renewing it, so a crashed scan blocks nobody for long). The second one says who holds it and leaves that
repository alone.

**What is recorded** (in `appsec.db`, never changed afterwards): every pass (a `job` recording); every attempt to scan
a commit (a `scan` recording: `ok` with its SBOM, or `failed` with why; a code scan says `scanner: "code"` in its
detail); a repository that can't be scanned (`skipped`, with the reason, once until the reason changes); each SBOM once
per content, and which commit has it (`sbom_observations`); every match run with the OSV snapshots it used; and each
code scan's findings once per content (`finding_sets`, `finding_set_items`: rule, file, lines, fingerprint, never
code), which commit has them and the renames since the previous scan (`finding_observations`), and each rule the first
time a scan reports it (`scan_rules`); infrastructure scans the same way (kind `infrastructure`), with the base images
each commit names (`dockerfile_images`); and each base-image lookup (a `scan` recording with `scanner: "image"`, not tied
to a repository), what it resolved to (`image_resolutions`), and each image's SBOM by digest (`image_sboms`). See
`docs/appsec-time-model.md`, "As built (E5b)", "As built (code findings)" and "As built (infrastructure and base
images)".

**What the pages can say**, and what to do:

| It says                                                       | Meaning and fix |
| ------------------------------------------------------------- | --------------- |
| **Not scanned yet**                                           | No scan has reached it. Press **Scan now**, or wait for the next pass |
| **Scan failed:** `syft failed: …` or `Timed out after 900 seconds` | The scanner failed on that commit. The schedule tries again a day later; **Scan now** at once. A large repository may need a higher `GITLIB_SCAN_JOB_TIMEOUT_SECONDS` or `GITLIB_SCAN_MAX_COPY_MB` |
| **Scan failed:** `Could not reach the scan runner …`         | The runner isn't running or isn't reachable. Check **Settings > Application security > Scan runner**. The schedule tries again in 30 minutes |
| **Can't be scanned:** it is not inside /home/node/git         | The clone is outside the `GITLIB_REPOS` folder the runner mounts. Move it inside, then **Rescan** |
| **Can't be scanned:** shallow clone, no default branch, no commits | See [Appsec watched list](#appsec-watched-list) |
| **SBOM made, not matched yet** / **matching failed**          | The SBOM is stored; matching it did not happen or failed. The daily re-match tries again; **Scan now** at once |
| **Not checked:** an ecosystem (e.g. `GitHub Actions (no database)`) | The runner had no OSV database for it, so those packages were not looked up. It downloads missing ones on the next match; check its snapshots (step 3 of [Appsec scan runner](#appsec-scan-runner-scan-runner)) |
| **Not checked:** `GitHub Actions (osv-scanner … cannot match GitHub Actions packages …)` | OSV-Scanner crashes on an advisory of an action the repository uses, so the runner matched everything else without that database (see [Appsec scan runner](#appsec-scan-runner-scan-runner)). Nothing to fix on your side; a later OSV-Scanner may lift it |
| **Open (0)** with **Not known:** … the default-branch tip … | The tip has no match run (not scanned yet, or scanning or matching it failed), so its issues are not known. The **Scans** section says why |
| **None found in the ecosystems checked**                       | Clean only for what was checked: see **Not checked** |
| **No known vulnerabilities**                                   | The matcher checked every ecosystem in the SBOM and found nothing, as of the snapshot shown |
| ***user:cli* is scanning it**                                 | Someone else holds its lease; it is scanned when they finish |
| **Code not scanned yet**                                       | No code scan has reached that commit. **Scan now**, or wait for the next pass |
| **The code scan failed:** `opengrep failed: …`                  | Opengrep failed on that commit. Like a failed SBOM scan, the schedule tries again a day later; **Scan now** at once |
| **The code scan failed:** `The scan runner cannot scan code …` | The runner was built before code scanning: rebuild it. SBOM scans go on meanwhile |
| **N files it could not read or parse**                         | Opengrep could not parse some files (a language version it does not know, a generated file); the rest were scanned. Which files is not recorded, since Opengrep's messages can quote the code |
| **Configuration not scanned yet** / **The configuration scan failed:** `trivy failed: …` | As for code scans: **Scan now**, or the schedule tries again a day later |
| Base image **not resolved yet**                                  | No pass has looked it up: it may be over the 10-a-pass limit. **Scan now** again |
| Base image **could not be resolved:** `… needs a login (or does not exist)` | A private image, or a typo. gitlib only pulls public images, anonymously. It is asked again a day later |
| Base image **could not be resolved:** `… is not a public registry` | The `FROM` names a registry by IP address, `localhost` or a single name (`registry:5000`): the runner never goes there |
| Base image **over the size limit, not pulled**                   | Larger than `GITLIB_SCAN_MAX_IMAGE_MB` (compressed). Raise it in `.env` if you want its SBOM |
| `base image in Dockerfile:3: $BASE needs a build argument that has no default` | The `FROM` depends on a build argument given at build time. Give the `ARG` a default to have it scanned |

### Appsec issues and triage

Findings at watched tips and tags are sorted into **issues** (README, "Issues and triage") at the end of every scan
pass and re-match pass, and once when the web server's scan schedule starts (so findings recorded before an upgrade
get issues without a rescan). The sort is a `job` recording by `job:issues`; it writes nothing when everything is
already sorted. To sort now:

```bash
docker compose exec web gitlib appsec issues sync
```

Triage is done on a repository's **Security** tab or with the CLI, and each act is one `user` recording (source
`gitlib triage`) by `user:web` or `user:cli` with what was done in its detail:

```bash
docker compose exec web gitlib appsec issues list <repo>          # open and suppressed, with age; --all for the rest
docker compose exec web gitlib appsec issues show <issue>         # statements in force and history
docker compose exec web gitlib appsec issues suppress <issue> --justification vulnerable_code_not_in_execute_path --reason "…"
docker compose exec web gitlib appsec issues unsuppress <issue>
docker compose exec web gitlib appsec issues merge <issue> <into>
docker compose exec web gitlib appsec issues split <issue> <advisory>
docker compose exec web gitlib appsec aliases different <advisory> <advisory> --reason "…"
docker compose exec web gitlib appsec issues list <repo> --kind code   # only code (or infrastructure) issues
docker compose exec web gitlib appsec rules list                        # rule aliases, and the rules scans have reported
docker compose exec web gitlib appsec rules alias opengrep <rule> <old-rule> --reason "…"
```

**Infrastructure issues** are keyed by file, check and resource (else the flagged lines, else the file), and follow
renames and rule aliases the same way. Base images' vulnerabilities are dependency issues, with the manifest
`<Dockerfile> FROM <image>`.

**Code issues** are keyed by rule, file (as first found) and the fingerprint of the matched lines. A finding keeps its
issue when it moves within its file, when its file is renamed (git's rename detection between the repository's code
scans), and when a rules upgrade renames its rule: the scan that first sees the new rule id records a **rule alias**
when GitLab's mapping gives it a stable id an older rule had under rules of another version (`job:scan`, with the reason
in `rule_aliases`). `gitlib appsec rules alias` records one by hand (source `gitlib rules`, `user:cli`), and
`--withdraw` takes it back. An alias applies to findings sorted after it is recorded; issues the rename already split
can be merged.

**What is recorded** (in `appsec.db`, never changed afterwards): `issues` (one row per issue), `issue_links` (which
issue each finding belongs to), `issue_merges`, `issue_statements` (OpenVEX statements, with when they are in force),
`advisory_alias_corrections` and `rule_aliases`. See `docs/appsec-time-model.md`, "As built (issues and triage)" and
"As built (code findings)".

| It says                                                          | Meaning and fix |
| ---------------------------------------------------------------- | --------------- |
| **N findings are not sorted into issues yet**                    | A scan or re-match finished but its sort did not run (or failed). The page starts one in the background and shows them on its next load; or run `gitlib appsec issues sync` |
| **Only in tags**                                                 | The issue is not at the default-branch tip, but a tag still has it: fixed on the branch, still in a release |
| **No longer found**                                              | Not at the tip or any tag now. Kept with its history; it opens again if it comes back |
| **backdated**                                                    | The statement's start is earlier than when it was entered. Reports of what was known before it was entered do not count it |
| **Fix in progress: Dependabot #N**                               | Dependabot watch's last check found an open pull request for the package. Nothing shows when the repository is not on Dependabot watch, or appsec has not recorded its GitHub copy (press **Sync now** on the Security page) |
| `… is not a copy of this issue's repository`                     | A statement for one clone only must name a clone of the same history |
| `Only issues of the same kind in the same repository can be merged` | Issues of different repositories are triaged separately |
| `… is the advisory issue … is keyed by`                           | Split another advisory off; to take merged issues apart, unmerge instead |

### Secret scanning

Every scan pass also scans each watched repository's **history** for committed secrets, under the same per-repository
lease, after its SBOMs: [Gitleaks](https://github.com/gitleaks/gitleaks) in the scan runner, over the whole history
behind the default-branch tip and every tag the first time a repository's history (its lineage) is scanned, then over
the commits added since the ones scanned before. A history scanned through one clone is not scanned again through
another clone of it. Each scan is a `secret_scan` recording; its `ok` outcome is written with the findings, the commits
it covered (`secret_scan_heads`) and their issues in one transaction. See README, "Secrets", for what the pages show.

**Never a value.** No secret, and no code around one, reaches `appsec.db`, the logs, the pages, the API or the CLI:

- Gitleaks runs in the runner without `--redact` and writes its report to its stdout, never to disk. The runner hashes
  each `Secret` (HMAC-SHA256 with the key below) and sends back only the rule, its description, the hash, the commit,
  the file, the line and column, the entropy, the commit date and Gitleaks' fingerprint (`commit:file:rule:line`,
  kept as data only, since it changes when a line moves). `Secret`, `Match`, the line, the author, the e-mail, the
  commit message and Gitleaks' fragment are dropped there. A file path that contains a secret found in the same scan
  is sent as "path withheld". Before answering, the runner checks that no secret it found is in any text it sends.
- The job's log says how many commits and findings, never what. When Gitleaks fails, the error keeps only its `ERR`
  lines (git's complaint, never a finding).
- Gitleaks logs a failed `git log` and still exits 0 with an empty report; the runner treats any error line as a failed
  scan, so a broken scan is never recorded as "no secrets".
- What a repository contains cannot hide anything: Gitleaks reads the history through a scratch repository of the
  runner's own (no diff driver, textconv or hook of the repository's runs), from an empty folder with an empty HOME,
  with `--ignore-gitleaks-allow`. A committed `.gitleaks.toml`, `.gitleaksignore` or `gitleaks:allow` comment changes
  nothing; mark a test value **not a secret** in gitlib instead.

**The key.** `appsec-key/secret-hash.key` in the app home: 64 hex characters (32 random bytes). Without a key, anyone
holding `appsec.db` could guess a weak secret and confirm the guess against a plain hash.

- *Where:* in Docker it is the `appsec-key` volume, mounted read-write into `web` and the `gitlib` CLI container at
  `/data/appsec-key` and read-only into `scan-runner` at `/appsec-key`. Both images make that folder owner 1000 (`web`'s
  user), group 10001 (the runner's group), mode `2750` (setgid), so whichever container creates the volume, the key
  `web` writes is `0640` with the runner's group, and nothing else can read it. Outside Docker the folder is `0700`
  and the key `0600`. (The runner runs as its own uid, so it could not read a `0600` file of `web`'s through any
  mount; sharing the folder's group is how it reads the key and nothing else of `/data`.)
- *Made:* the first time gitlib scans for secrets, if it has never hashed one. Never when appsec is off.
- *Backed up:* with `appsec.db` (see [What a backup is](#what-a-backup-is)); a restore puts it back with the right mode
  and the volume's group. (gitlib before v1.0 restored it with `web`'s group instead, which the runner cannot read;
  the fix is in the table below.)
- *Missing after secrets were hashed* (a restore without it, a deleted volume): gitlib does not make a new one by
  itself, because a new key gives every secret a new hash, so each one found again would become a new issue. Secret
  scans stop and the Security pages, `gitlib appsec secret-key` and each scan say so. Restore the key from a backup
  (`scripts/restore.sh`, which restores `appsec.db` and the key together). To start over on purpose:
  `docker compose exec web gitlib appsec secret-key --new`.
- *Changed* (another key restored or made): every hash is recorded with its key's id. The pages and
  `gitlib appsec secret-key` then say that some secrets were hashed with another key: found again, they become new
  issues (merge them by hand, or restore the old key).
- *Seen by the runner:* **Settings > Application security** shows the key's id and whether the runner reads the same
  one. A secrets job names the id of gitlib's key, and the runner refuses to hash with any other.

```bash
docker compose exec web gitlib appsec secret-key                 # the key's id; which keys recorded secrets used
docker compose exec web gitlib appsec issues list <repo> --all   # the repository's secrets, rotated ones too
docker compose exec web gitlib appsec issues rotation <issue> rotated --reason "revoked on GitHub; new one in the vault"
```

| It says | Meaning and fix |
| ------- | --------------- |
| **Its history has not been scanned yet** | No secret scan has finished for it: wait for the next pass, or **Scan now** |
| **not scanned: This scan runner was built before secret scanning** | `docker compose up -d --build scan-runner` (or `scripts/deploy.sh`) |
| **not scanned: The secret-hashing key is missing from …** | See "Missing" above |
| `The scan runner's secret-hashing key (id …) is not gitlib's (id …)` | The runner mounts another volume than `web`. Check that both use `appsec-key` (`docker compose config`), then restart the runner |
| `The scan runner may not read the secret-hashing key …` | The volume's folder or the key lost the runner's group or mode, for example after a restore with gitlib before v1.0: `docker compose exec -u 0 web sh -c 'chgrp -R 10001 /data/appsec-key && chmod 2750 /data/appsec-key && chmod 0640 /data/appsec-key/secret-hash.key'` |
| `gitleaks failed: [git] fatal: …` | git could not read part of the history (a broken clone, missing objects). Fix the clone (`git fsck`); the schedule tries again a day later, **Scan now** at once |
| **path withheld** | The file's own name contains the secret, so it is not stored. `git log --all -- '*<part of the name>*'` in the clone finds it |

**Limits.** A first scan of a large history can take a while (its job may run up to an hour). Gitleaks reads diffs,
so a secret added in a merge commit's own changes is not seen. A new Gitleaks version does not rescan history already
scanned. The SBOM scans (above) store the names of the files Syft lists; a file *named* after a secret that Syft lists
at a tip or tag would be in the stored SBOM, not withheld. Exports withhold it (see "Appsec SBOMs and exports").

### Appsec CVE search and release reports

Both read what scans recorded; neither scans, syncs, writes or reaches the runner (README, "CVE search" and "Release
reports"). They are under **Security** in the web app, and in the CLI:

```bash
docker compose exec web gitlib appsec cve CVE-2021-23337 [--json]              # who has it, at which commits and refs, since when
docker compose exec web gitlib appsec cve GHSA-35jh-r3h4-6jhm --as-of 2026-12-01T00:00:00Z  # as gitlib knew it then
docker compose exec web gitlib appsec release-report <repo> <tag> [--json]     # the four views of one release
```

**Since when** reads each affected clone's git history from its object store (`git rev-list --first-parent`,
`git cat-file`), in the `web` container where the clones are mounted. It never reads the working folder, takes no
lock and never fetches (a partial clone's missing objects make it say the answer is unknown instead). Answers are kept
in memory for the life of the process: history behind a commit never changes. It looks back at most 20,000 commits and
reads at most 300 versions of the manifest; a manifest bigger than 64 MiB is not read.

| It says | Meaning and fix |
| --- | --- |
| **Not checked:** not scanned / scanned, not matched yet | That tip or tag has no SBOM or match run yet: it says nothing either way. Press **Scan now** |
| **Not checked:** matched without a database for its ecosystem | The runner had no OSV database for the vulnerability's ecosystem in that run; see the **Not checked** row in [Appsec scans](#appsec-scans) |
| **No match run has reported an advisory with the id …** | gitlib holds advisories only from match output, so nothing scanned has it, or the id is mistyped |
| **since when unknown, gitlib can't read …** | The SBOM found the package in a manifest gitlib has no reader for (`pom.xml`, a binary) |
| **since when unknown, … does not list … the way gitlib reads it** | The manifest at the scanned commit doesn't list that version where gitlib looks. Report it with the manifest's kind |
| **since when unknown, the clone was not found at …** | The clone moved or is gone: **Sync now** on the Security page follows a moved clone |
| **at or before *date*** | Still there at the oldest commit gitlib looked at (its limits above), so it arrived then or earlier |
| **Not scanned by ship time** | gitlib had no SBOM of the release's commit when it shipped: everything known now was learned after |
| **The ship time is approximate** | It is when gitlib first saw the tag. Set the real one: `gitlib appsec ship-time <repo> <tag> <time>` |

### Appsec SBOMs and exports

The SBOM view, the comparison of two releases and the exports read what scans recorded; none scans, writes or reaches
the runner (README, "SBOMs, releases compared, and exports"). In the web app they are on each repository's
**Security** tab, and the Security page has the exports for every watched repository. Downloads are plain links to
`/api/appsec/export`, which answers 404 while appsec is off. In the CLI:

```bash
docker compose exec web gitlib appsec sbom <repo> v1.2.0                       # the SBOM of a tag, its base images
docker compose exec web gitlib appsec sbom <repo> tip --image sha256:…         # one base image's packages
docker compose exec web gitlib appsec sbom-diff <repo> v1.1.0 v1.2.0 [--json]  # what changed between two releases
docker compose exec web gitlib appsec export sbom <repo> v1.2.0 --format spdx -o /backups/
docker compose exec web gitlib appsec export findings --format sarif -o /backups/  # every watched repository
docker compose exec web gitlib appsec export vex <repo> --as-of 2026-12-01T00:00:00Z
```

Without `-o` the export goes to stdout, unchanged, so it can be piped; with `-o` a folder takes the export's own file
name. Formats, checked against their official schemas in the tests:

| Export | Format | What is in it |
| --- | --- | --- |
| SBOM | CycloneDX 1.6 (as Syft made it) | The stored document; `metadata.component` names the commit or image asked for, and `metadata.properties` gitlib's content hash (`gitlib:sbom:sha256`) |
| SBOM | SPDX 2.3 JSON | One package per component (purl, hashes, licences when they read as SPDX ids, where found); operating-system and file components are left out |
| Findings | SARIF 2.1.0 | One run per repository, tool `gitlib`; dependency, code, configuration and secret issues; suppressed ones carry a suppression; `partialFingerprints` holds gitlib's issue id |
| Findings | JSON, CSV | gitlib's own: every issue's kind, state, severity, ids, package, places and triage. CSV fields a spreadsheet would read as a formula start with `'` |
| Triage | OpenVEX 0.2.0 | The statements in force on dependency issues (one per issue and repository), the repository as `pkg:generic/<path>` with the package as a subcomponent. `--as-of` gives those in force then, as recorded by then |

**Secrets.** Every string of every export is checked against the secrets gitlib has found, with the secret-hashing
key: a string that holds one is replaced whole by `(withheld: it contains a secret)`. `-o` says how many were. Secret
issues export as their id, places and rotation status only. A secret hashed with an older key (after `gitlib appsec
secret-key --new`) can't be searched for until the history is scanned with the new key.

| It says | Meaning and fix |
| --- | --- |
| **No triage statement on a dependency issue is in force** | OpenVEX needs at least one statement: suppress an issue first, or pick an earlier `--as-of` |
| **… names no tag, default branch or scanned commit** | Give a tag, `tip`, or the id of a commit gitlib scanned (`gitlib appsec results <repo>` lists them) |
| **That commit has no SBOM yet** | It was not scanned, or its scan failed: **Scan now** |
| **Packages not compared: … has no SBOM yet** | One side was not scanned; the issues of kinds scanned at both are still compared |

## 8. Troubleshooting

| Symptom                                                         | Likely cause and fix                                                                                                                                              |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `port is already allocated` / `address already in use`          | Something else uses the port. Set `GITLIB_PORT` (or `GITLIB_MEILI_PORT`) in `.env` to a free one. `npm run web` also refuses to start on a busy 4000.             |
| No repositories listed                                          | `GITLIB_REPOS` (default `~/git`) is wrong, not shared with Docker Desktop, or empty. Check `docker compose exec web ls /home/node/git`. Press **Rescan** after fixing.              |
| Repo pages show no GitHub data / community scores               | Add `GITLIB_GITHUB_TOKEN` to `.env` (anonymous GitHub limit is 60 requests/hour), then `docker compose up -d`. Confirm the repo has a GitHub `origin` remote. Scores are stored and refreshed daily; press **Refresh scores** to fetch now. |
| No blue "needs `git pull`" dots, or a note says "Couldn't check N repositories for new upstream commits" | The server asks each repo's remote itself (`git ls-remote`), so the remote must be reachable from where it runs, with no prompt. In Docker that means public HTTPS remotes work, but SSH remotes (`git@github.com:…`) and private HTTPS ones fail unless you give the container keys or a credential helper. The note shows git's first error. Answers are cached for five minutes; press **Rescan** to check again. |
| GitHub / GitLab tab is empty or says "isn't included"           | The Repositories page lists GitHub repos with `GITLIB_GITHUB_TOKEN` and GitLab projects with `GITLIB_GITLAB_TOKEN` (`read_api`; or `GITLIB_GITLAB_USERNAME` for public ones, plus `GITLIB_GITLAB_URL` if self-hosted). Add it to `.env`, run `docker compose up -d`, then press **Refresh**. A rejected token (401) is reported on the page, with the last stored list still shown. The lists are stored in the database and re-checked every `GITLIB_REPO_REFRESH_HOURS` (default 6). |
| "Search falls back to substring matching"                       | Meilisearch is down or unreachable. `docker compose ps`, `docker compose logs meilisearch`. After changing `GITLIB_MEILI_API_KEY` run `docker compose up -d` so both containers get the new value. |
| `meilisearch` unhealthy, logs say "database version (X) is incompatible with your current engine version (Y)" | The data volume was written by another Meilisearch version. Compose sets `MEILI_UPGRADE_DB` so this normally migrates itself; if the upgrade fails or you rolled the image back (downgrades are not supported), the index is derived, so reset it: `docker compose down && docker volume rm gitlib_meili-data && docker compose up -d`. Notes and settings in `gitlib-data` are not affected. |
| `meilisearch` will not start with `MEILI_ENV=production`        | Production mode requires a key of at least 16 characters in `GITLIB_MEILI_API_KEY`.                                                                               |
| No **Ask** button, no Ollama section in Settings, no Dependabot notes | AI is off, which is the default. Turn it on under **Settings > AI**, with `GITLIB_AI_ENABLED=true` in `.env`, or `[ai] enabled = true` in `config.toml`; see [AI is off after an upgrade](#ai-is-off-after-an-upgrade). `docker compose run --rm gitlib ai status` says what is in effect. |
| Ask panel says "Cannot reach Ollama at …"                       | Inside Docker `localhost` is the container. Set `GITLIB_OLLAMA_HOST` in `.env` to the Ollama machine's address, then `docker compose up -d`. On that machine Ollama must listen beyond loopback (`OLLAMA_HOST=0.0.0.0:11434`) and its firewall must allow the port. Test with `curl http://<host>:11434/api/version`. |
| Ask panel is slow to answer, or the model reloads between questions | Ollama unloads an idle model after 5 minutes (`OLLAMA_KEEP_ALIVE` on that machine), and reloads it when a request changes the context size, so other tools using the same Ollama with a different context size cause reloads. Check what is loaded with `ollama ps` on that machine. |
| `permission denied` writing to `/backups`                       | The backups directory is not writable by uid 1000: `sudo chown 1000:1000 "$GITLIB_BACKUPS"`.                                                                      |
| **Clone locally** fails with `Read-only file system`            | The container still has the old read-only repos mount. Pull the current `docker-compose.yml` and run `docker compose up -d` to recreate it (a restart keeps the old mount). Check with `docker compose exec web touch /home/node/git/.w && docker compose exec web rm /home/node/git/.w`. |
| **Clone locally** fails with `Permission denied`                | The host directory behind `GITLIB_REPOS` is not writable by uid 1000 (Docker creates a missing one as root). `sudo chown 1000:1000 "$GITLIB_REPOS"`, then try again. |
| **Clone locally** fails with `could not read Username`          | The repository is private. Cloning uses its plain HTTPS URL with no credentials, so only public repos clone from the app. Clone private ones on the server yourself (`git clone` over SSH or with a credential helper) and press **Rescan**. |
| Notes missing after moving to a new machine                     | The repos are at a different path under the scan root, or you restored from a non-Docker `~/.git-library` ([Developing](#2-developing)).                          |
