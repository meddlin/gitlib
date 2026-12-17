# AGENTS.md

## Where changes go

The self-hosted GitLab project is the primary repository. GitHub is a push mirror: GitLab pushes its branches and tags
there, and it overwrites anything committed on GitHub directly. Details are in [`docs/gitlab.md`](docs/gitlab.md).

- Find the GitLab remote with `git remote -v`. It's the one that isn't on github.com, and most checkouts name it
  `gitlab`.
- Start branches from GitLab's `main`, push them to the GitLab remote, and open merge requests with `glab mr create`.
- The pipeline that gates a merge is `.gitlab-ci.yml`. Check it with `glab ci status`.
- Leave the GitHub remote read-only: no pushes, no `gh pr create`. The mirror carries every change there.
- Write the GitLab server's hostname nowhere in the repository. GitHub is public, and the server is on a private
  network.

## GitHub Actions

Every `uses:` reference in `.github/workflows/` (and in any composite action under `.github/actions/`) must be pinned to a full 40-character commit SHA. Mutable refs (tags like `v4`, branches like `main`, or short SHAs) are not allowed, because they can be moved to point at different code.

Write the SHA and keep the human-readable version in a trailing comment:

```yaml
- uses: actions/checkout@<full-40-char-sha> # v4.2.2
```

When adding or updating an action:

- Resolve the SHA of the exact release tag you want, e.g. `git ls-remote https://github.com/actions/checkout 'refs/tags/v4.2.2^{}' refs/tags/v4.2.2`. If the tag is annotated, use the dereferenced (`^{}`) commit SHA.
- Never copy a SHA from a fork or an unverified source; confirm it belongs to the action's own repository.
- Put the version in the trailing comment so Dependabot can keep the pin current.
- Do not use `@main`, `@master`, `@latest`, or a bare major tag, even for first-party `actions/*` actions.
- Local actions (`uses: ./path`) and `docker://` images must also be immutable; pin Docker images by `@sha256:` digest.

Before finishing any change that touches a workflow, check for violations:

```bash
grep -rnE 'uses:\s*[^./][^@]*@' .github | grep -vE '@[0-9a-f]{40}(\s|$)'
```

No output means every external action is pinned.
