// How severe an advisory is, worked out from its OSV record when it is read (never stored, so a better rule here
// applies to every advisory already held), and a vulnerability group's severity: the highest of its advisories.
//
// OSV gives severity as CVSS vectors (`severity: [{ type: "CVSS_V3", score: "CVSS:3.1/AV:N/..." }]`), and some
// sources add a label (GitHub's `database_specific.severity`, Ubuntu's priority). In order, the first that applies:
//   1. a CVSS v3.x vector: its base score, rated as CVSS v3 does (critical from 9.0, high 7.0, medium 4.0, low 0.1);
//   2. a label: CRITICAL, HIGH, MODERATE or MEDIUM, LOW;
//   3. an Ubuntu priority;
//   4. a CVSS v2 vector: its base score, rated as v2 does (no critical);
//   otherwise "unknown". CVSS v4 vectors are not scored here: their scoring needs the specification's lookup tables.
//   GitHub advisories with one also carry a label, which rule 2 reads.

export const SEVERITY_LEVELS = ["critical", "high", "medium", "low", "none", "unknown"] as const;
export type SeverityLevel = (typeof SEVERITY_LEVELS)[number];

export interface SeverityRating {
  level: SeverityLevel;
  /** The CVSS base score, when the level came from a vector. */
  score: number | null;
  /** What the level came from: `CVSS_V3`, `CVSS_V2`, `label` or `Ubuntu`; null for unknown. */
  source: "CVSS_V3" | "CVSS_V2" | "label" | "Ubuntu" | null;
  /** The vector scored, when there was one. */
  vector: string | null;
}

/** One entry of an OSV record's `severity` array. */
export interface OsvSeverity {
  type: string;
  score: string;
}

export const UNKNOWN_SEVERITY: SeverityRating = { level: "unknown", score: null, source: null, vector: null };

/** Higher is more severe; unknown is lowest so that any known level wins in a group. */
const RANK: Record<SeverityLevel, number> = { critical: 5, high: 4, medium: 3, low: 2, none: 1, unknown: 0 };

export function compareSeverity(a: SeverityRating, b: SeverityRating): number {
  return RANK[a.level] - RANK[b.level] || (a.score ?? -1) - (b.score ?? -1);
}

/** The most severe of `ratings` (by level, then score), or unknown when there are none. */
export function highestSeverity(ratings: Iterable<SeverityRating>): SeverityRating {
  let best = UNKNOWN_SEVERITY;
  for (const rating of ratings) if (compareSeverity(rating, best) > 0) best = rating;
  return best;
}

function v3Level(score: number): SeverityLevel {
  if (score >= 9) return "critical";
  if (score >= 7) return "high";
  if (score >= 4) return "medium";
  if (score > 0) return "low";
  return "none";
}

function v2Level(score: number): SeverityLevel {
  if (score >= 7) return "high";
  if (score >= 4) return "medium";
  if (score > 0) return "low";
  return "none";
}

const LABELS: Record<string, SeverityLevel> = { critical: "critical", high: "high", moderate: "medium", medium: "medium", low: "low" };
const UBUNTU: Record<string, SeverityLevel> = { critical: "critical", high: "high", medium: "medium", low: "low", negligible: "low" };

function metrics(vector: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of vector.split("/")) {
    const [key, value] = part.split(":");
    if (key && value !== undefined) out.set(key, value);
  }
  return out;
}

/** CVSS v3.0 and v3.1 base score (the specifications' section 7.1), or null for a vector missing a base metric. */
export function cvss3BaseScore(vector: string): number | null {
  const version = /^CVSS:3\.([01])\//.exec(vector)?.[1];
  if (version === undefined) return null;
  const m = metrics(vector);
  const scope = m.get("S");
  const av = ({ N: 0.85, A: 0.62, L: 0.55, P: 0.2 } as Record<string, number>)[m.get("AV") ?? ""];
  const ac = ({ L: 0.77, H: 0.44 } as Record<string, number>)[m.get("AC") ?? ""];
  const pr = (scope === "C" ? { N: 0.85, L: 0.68, H: 0.5 } : ({ N: 0.85, L: 0.62, H: 0.27 } as Record<string, number>))[m.get("PR") ?? ""];
  const ui = ({ N: 0.85, R: 0.62 } as Record<string, number>)[m.get("UI") ?? ""];
  const cia = { H: 0.56, L: 0.22, N: 0 } as Record<string, number>;
  const c = cia[m.get("C") ?? ""];
  const i = cia[m.get("I") ?? ""];
  const a = cia[m.get("A") ?? ""];
  if ((scope !== "U" && scope !== "C") || [av, ac, pr, ui, c, i, a].some((value) => value === undefined)) return null;
  const iss = 1 - (1 - c!) * (1 - i!) * (1 - a!);
  const impact = scope === "U" ? 6.42 * iss : 7.52 * (iss - 0.029) - 3.25 * (iss - 0.02) ** 15;
  const exploitability = 8.22 * av! * ac! * pr! * ui!;
  if (impact <= 0) return 0;
  const raw = scope === "U" ? Math.min(impact + exploitability, 10) : Math.min(1.08 * (impact + exploitability), 10);
  return version === "1" ? roundUp31(raw) : Math.ceil(raw * 10) / 10;
}

/** CVSS v3.1's Roundup, which avoids floating-point surprises (specification, appendix A). */
function roundUp31(value: number): number {
  const scaled = Math.round(value * 100_000);
  return scaled % 10_000 === 0 ? scaled / 100_000 : (Math.floor(scaled / 10_000) + 1) / 10;
}

/** CVSS v2 base score (the v2 guide's section 3.2.1), or null for a vector missing a base metric. */
export function cvss2BaseScore(vector: string): number | null {
  const m = metrics(vector.replace(/^\(|\)$/g, ""));
  const av = ({ L: 0.395, A: 0.646, N: 1 } as Record<string, number>)[m.get("AV") ?? ""];
  const ac = ({ H: 0.35, M: 0.61, L: 0.71 } as Record<string, number>)[m.get("AC") ?? ""];
  const au = ({ M: 0.45, S: 0.56, N: 0.704 } as Record<string, number>)[m.get("Au") ?? ""];
  const cia = { N: 0, P: 0.275, C: 0.66 } as Record<string, number>;
  const c = cia[m.get("C") ?? ""];
  const i = cia[m.get("I") ?? ""];
  const a = cia[m.get("A") ?? ""];
  if ([av, ac, au, c, i, a].some((value) => value === undefined)) return null;
  const impact = 10.41 * (1 - (1 - c!) * (1 - i!) * (1 - a!));
  const exploitability = 20 * av! * ac! * au!;
  const f = impact === 0 ? 0 : 1.176;
  return Math.round((0.6 * impact + 0.4 * exploitability - 1.5) * f * 10) / 10;
}

/** The severity of one advisory version, from its `severity` array and `database_specific.severity` label. */
export function rateAdvisory(severity: readonly OsvSeverity[], label: string | null): SeverityRating {
  const scored = (type: "CVSS_V3" | "CVSS_V2", score: (vector: string) => number | null, level: (score: number) => SeverityLevel) =>
    highestSeverity(
      severity
        .filter((entry) => entry.type === type)
        .flatMap((entry) => {
          const value = score(entry.score);
          return value === null ? [] : [{ level: level(value), score: value, source: type, vector: entry.score }];
        }),
    );
  const v3 = scored("CVSS_V3", cvss3BaseScore, v3Level);
  if (v3.level !== "unknown") return v3;
  const labelled = label === null ? undefined : LABELS[label.trim().toLowerCase()];
  if (labelled) return { level: labelled, score: null, source: "label", vector: null };
  const ubuntu = highestSeverity(
    severity.flatMap((entry) => {
      const level = entry.type === "Ubuntu" ? UBUNTU[entry.score.trim().toLowerCase()] : undefined;
      return level ? [{ level, score: null, source: "Ubuntu" as const, vector: null }] : [];
    }),
  );
  if (ubuntu.level !== "unknown") return ubuntu;
  return scored("CVSS_V2", cvss2BaseScore, v2Level);
}
