# gitlib's Compose rules

Infrastructure scanning runs these with Opengrep on Compose files, because Trivy (the infrastructure scanner) has no
Compose checks. They were written for gitlib. Each rule names the service it found through `$SERVICE`; the scan runner
uses that name as the finding's resource, so a finding keeps its issue when lines move.

Each rule is one file with one rule, `id` starting with `gitlib-compose-`. Severity comes from
`metadata.security-severity`. To change what a rule matches without changing its issues, keep its `id`. If a rule must
be renamed, add the old id to `metadata.gitlib-aliases`.

`select-rules.mjs` copies these into the image next to GitLab's SAST rules (see `Dockerfile.scan-runner`).
