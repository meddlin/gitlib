# GitLab: CI and the push mirror to GitHub

gitlib has a copy on a self-hosted GitLab (Community Edition, Free tier) next to the GitHub repository. This page
covers the GitLab pipeline and how to set up a push mirror so GitLab sends every change on to GitHub.

## CI

`.gitlab-ci.yml` runs a pipeline for every merge request, and again on the default branch after a merge:

| Job        | What it does                                                                                      |
| ---------- | ------------------------------------------------------------------------------------------------- |
| `build`    | `npm ci`, `npm run typecheck`, `npm run build`                                                     |
| `test`     | `npm test`, with a JUnit report that the MR page shows                                             |
| `opengrep` | `scripts/ci/opengrep-scan.sh`: opengrep with the community rules; fails on ERROR-severity findings |

- **Runner.** The jobs carry the tags `linux` and `docker`, which match the Linux runner that uses the Docker
  executor. They run in `node:24-trixie`, pinned by digest in `default.image`. To move to a newer image, look up the
  tag's current digest and replace both the tag and the digest. npm's download cache is kept in GitLab's cache, keyed
  on `package-lock.json`.
- **opengrep.** The script pins the opengrep release and checks its SHA-256 against the digest GitHub publishes for
  the release asset. It also pins the [opengrep-rules](https://github.com/opengrep/opengrep-rules) commit. In CI,
  both are kept in GitLab's cache (`.cache/opengrep`). The cache key comes from the script, so changing a pinned
  version starts a fresh download. WARNING and INFO findings (mostly style) don't fail the job. They go into the job
  artifacts: `gl-sast-report.json` (GitLab SAST format), `opengrep.sarif`, `opengrep.json` and `opengrep.txt`.
- **Where the binary comes from.** Downloads from GitHub releases have been very slow from this network (about
  17 KB/s), so CI first fetches the binary from this project's generic package registry, as package `opengrep`.
  The version is the release tag, such as `v1.14.1`, and the file is the asset name, such as
  `opengrep_manylinux_x86`. The copy there must match the pinned SHA-256 too. If it's missing or doesn't match, the
  script downloads from GitHub instead, which can take most of the hour the job allows.
- **Upgrading opengrep.** Change `OPENGREP_VERSION` and the three digests at the top of the script. The comment there
  gives the `gh` command that prints the digests. Then download the Linux asset from the GitHub release, check its
  SHA-256, and upload it to the registry. Without that upload, CI falls back to the slow GitHub download:

  ```bash
  glab api -X PUT "projects/<namespace>%2F<project>/packages/generic/opengrep/<version>/opengrep_manylinux_x86" \
    --input opengrep_manylinux_x86 -H 'Content-Type: application/octet-stream'
  ```
- **Scanning locally.** Run `scripts/ci/opengrep-scan.sh` from the repo root (it needs curl, git and node). It keeps the
  binary and rules in `~/.cache/gitlib-ci`. If you already have the same opengrep release installed, copy it to
  `~/.cache/gitlib-ci/opengrep-<version>/<asset>` (for example `opengrep-v1.14.1/opengrep_osx_arm64`). The script
  checks the copy's SHA-256 and uses it instead of downloading.
- **Making the build required.** In the project, go to **Settings > Merge requests > Merge checks** and tick
  **Pipelines must succeed**. An MR then can't merge until `build`, `test` and `opengrep` pass.

## Push mirror: GitLab to GitHub

A push mirror makes GitLab the source of truth. After every push to GitLab, GitLab pushes its branches and tags to
GitHub. Commits made on GitHub are overwritten (or, with **Keep divergent refs**, they block the mirror), so from
then on merge only on GitLab.

### 1. Bring GitLab up to date first

If anything was merged on GitHub since the GitLab copy was made, push it to GitLab before you turn the mirror on:

```bash
git fetch origin
git push gitlab origin/main:main
```

(`origin` is GitHub and `gitlab` is the GitLab remote here; use your own remote names.)

### 2. Create a GitHub token for the mirror

On GitHub, open **Settings > Developer settings > Personal access tokens > Fine-grained tokens > Generate new
token**:

- **Repository access:** *Only select repositories*, and pick only this repository.
- **Permissions:**
  - **Contents:** Read and write. This permission lets the mirror push branches and tags.
  - **Workflows:** Read and write. The repository has `.github/workflows`, and GitHub rejects any push that changes
    a workflow file unless the token has this permission.
  - **Metadata:** read-only, which GitHub adds on its own.
- **Expiration:** pick a date and note it. When the token expires, the mirror stops updating.

Copy the token. GitHub shows it only once.

### 3. Add the mirror in GitLab

In the GitLab project, open **Settings > Repository** and expand **Mirroring repositories**. Select **Add new**, then
fill in:

- **Git repository URL:** `https://github.com/<owner>/<repo>.git`
- **Mirror direction:** Push
- **Authentication method:** Username and password
- **Username:** the GitHub username that owns the token
- **Password:** the token
- **Keep divergent refs:** recommended while you move over. If a branch on GitHub has commits that GitLab
  doesn't have, GitLab skips that branch and marks the update failed instead of overwriting it. Without this
  option, GitLab force-pushes over them. After you create the mirror, you can change this option only through the API.
- **Only mirror protected branches:** optional. Branches that aren't protected (such as MR branches) stay on GitLab,
  and updates go out within a minute instead of five.

Select **Mirror repository**. (**Mirror specific branches**, the regex filter, is a Premium feature and doesn't
appear on CE.)

### 4. Check that it works

In **Mirrored repositories**, select **Update now** (the retry icon) on the new mirror. When **Last successful
update** shows a time, compare the two copies:

```bash
git ls-remote origin refs/heads/main
git ls-remote gitlab refs/heads/main
```

The two SHAs should match. After that, every push to GitLab reaches GitHub within about five minutes.

### Doing it with the API instead

`glab` can create the same mirror. GitLab's API takes the credentials inside the URL and doesn't show them back:

```bash
read -rs GITHUB_TOKEN   # paste the token; it isn't echoed
glab api -X POST "projects/<namespace>%2F<project>/remote_mirrors" \
  -f url="https://<github-username>:${GITHUB_TOKEN}@github.com/<owner>/<repo>.git" \
  -F enabled=true -F keep_divergent_refs=true -F only_protected_branches=false
unset GITHUB_TOKEN
```

The response includes the mirror's `id`. To push now, run
`glab api -X POST "projects/<namespace>%2F<project>/remote_mirrors/<id>/sync"`. To put in a new token later, run
`PUT .../remote_mirrors/<id>` with a new `url`.

### Things to know once it runs

- **GitHub Actions keep running.** Mirrored pushes to `main` trigger `.github/workflows/ci.yml` on GitHub, as a
  direct push would.
- **Dependabot PRs are opened on GitHub.** Merging one there makes GitHub's `main` diverge from GitLab's. Bring the
  change in through a GitLab MR instead (for example, cherry-pick the Dependabot commit), then close the GitHub PR.
- **Branches and tags.** Tags are mirrored too. A branch deleted on GitLab after it was merged into the default
  branch is deleted on GitHub at the next push. Unmerged branches are kept. Branches that exist only on GitHub are
  left alone.
- **The token is tied to its owner.** If the token expires or is revoked, or the GitLab user who set up the mirror
  is removed, the mirror stops. Replace the token with the API call above, or delete the mirror and add it again.
- **The GitLab server must reach github.com** over HTTPS (port 443) to push.
- **"Received RST_STREAM with error code 2"** from GitHub usually means GitHub's *Block command line pushes that
  expose my email* setting is on and a commit uses a private email, or a file is over GitHub's 100 MB limit.
