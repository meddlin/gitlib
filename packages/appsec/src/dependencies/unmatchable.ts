// Ecosystems OSV-Scanner cannot match at all, and why, in words the pages and the CLI show instead of the runner's
// own reason (which names the crash). Checked 2026-12-17 on OSV-Scanner 2.7.1 and 2.8.0, and
// 2026-12-29 on 2.8.1.

/** Why an ecosystem is never matched, by OSV ecosystem name. */
export const UNMATCHABLE_ECOSYSTEMS: Readonly<Record<string, string>> = {
  "GitHub Actions":
    "no OSV-Scanner version can match GitHub Actions yet: it has no version rules for them and crashes on their advisories, so the actions your workflows use are listed in the SBOM but never looked up",
};

/** The reason to show for an ecosystem a match left unchecked: the known limit, else the runner's own reason. */
export const uncheckedReason = (ecosystem: string, reason: string): string => UNMATCHABLE_ECOSYSTEMS[ecosystem] ?? reason;
