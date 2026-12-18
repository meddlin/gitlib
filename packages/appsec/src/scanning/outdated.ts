// Whether a commit's newest scan was made with older scanners or rules than the runner has now. A scan pass rescans
// the default-branch tip when it was (owner's decision, 2026-12-18): a new runner image's Syft, Opengrep, Trivy, code
// rules or Compose rules reach the tip on the next pass. Tags keep the scan they had, so a release report reads the
// same as before; `--rescan` (Scan now) rescans them on demand. Secret scanning is not rescanned: Gitleaks scans the
// commits new since the last scan, and the history behind them was already scanned once.

import type { HealthResponse, RulesInfo, ToolInfo } from "../scan-runner/contract.js";
import type { FindingKind } from "../findings/schema.js";

/** The scanners and rules the runner has now, as its health report gives them (null: unknown, so never "outdated"). */
export interface CurrentScanners {
  tools: { syft: string | null; opengrep: string | null; trivy: string | null };
  rules: { code: RulesInfo | null; compose: RulesInfo | null };
}

export function currentScanners(health: HealthResponse): CurrentScanners {
  return {
    tools: { syft: health.tools.syft ?? null, opengrep: health.tools.opengrep ?? null, trivy: health.tools.trivy ?? null },
    rules: { code: health.rules?.code ?? null, compose: health.rules?.compose ?? null },
  };
}

const rulesLabel = (rules: Pick<RulesInfo, "name" | "version">): string => `${rules.name} ${rules.version}`;
const sameRules = (a: RulesInfo, b: RulesInfo): boolean => a.name === b.name && a.version === b.version && a.commit === b.commit && a.count === b.count;

/** Why `tool` at `version` is out of date, or null when it is current (or what is current is unknown). */
function toolChange(name: keyof CurrentScanners["tools"], version: string | null, current: CurrentScanners): string | null {
  const now = current.tools[name];
  if (now === null || version === now) return null;
  return version === null ? `${name} ${now} added` : `${name} ${version} → ${now}`;
}

/** Why an SBOM made by `generator` is out of date, or null. */
export function sbomOutdated(generator: { name: string; version: string }, current: CurrentScanners): string | null {
  return generator.name === "syft" ? toolChange("syft", generator.version, current) : null;
}

/**
 * Why a code or infrastructure scan made with `tools` and `rules` is out of date, or null. Code runs Opengrep with the
 * code rules; infrastructure runs Trivy (its checks come with its version) and, when the image has them, Opengrep
 * with the Compose rules.
 */
export function findingsOutdated(kind: FindingKind, scan: { tools: readonly ToolInfo[]; rules: readonly RulesInfo[] }, current: CurrentScanners): string | null {
  const version = (name: string) => scan.tools.find((tool) => tool.name === name)?.version ?? null;
  const reasons: string[] = [];
  const wanted: RulesInfo | null = kind === "code" ? current.rules.code : current.rules.compose;
  const tools: (keyof CurrentScanners["tools"])[] = kind === "code" ? ["opengrep"] : wanted ? ["trivy", "opengrep"] : ["trivy"];
  for (const tool of tools) {
    const change = toolChange(tool, version(tool), current);
    if (change) reasons.push(change);
  }
  if (wanted) {
    const had = scan.rules.find((rules) => rules.name === wanted.name) ?? scan.rules[0] ?? null;
    if (!had) reasons.push(`${rulesLabel(wanted)} added`);
    else if (!sameRules(had, wanted)) reasons.push(had.name === wanted.name && had.version === wanted.version ? `${rulesLabel(wanted)} changed` : `${rulesLabel(had)} → ${rulesLabel(wanted)}`);
  }
  return reasons.length > 0 ? reasons.join(", ") : null;
}
