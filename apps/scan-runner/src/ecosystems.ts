// Which OSV ecosystems an SBOM needs, read from its components' package URLs (purls).
//
// OSV publishes one database per base ecosystem (npm, PyPI, Debian, ...), and OSV-Scanner reads
// `<cache>/osv-scalibr/<base ecosystem>/all.zip` for each package it looks up. The runner uses this list to download
// missing databases before a run, and to report ecosystems it had no database for. The mapping follows OSV's ecosystem
// names (https://osv-vulnerabilities.storage.googleapis.com/ecosystems.txt); purl types it does not know are left to
// OSV-Scanner, and any database OSV-Scanner then misses still shows up in the result through its own error message.

import { isRecord } from "./contract.js";

/** purl type → OSV ecosystem, for types whose ecosystem does not depend on the namespace. */
const BY_TYPE: Record<string, string> = {
  bitnami: "Bitnami",
  cargo: "crates.io",
  composer: "Packagist",
  cran: "CRAN",
  gem: "RubyGems",
  // Syft gives the actions a workflow uses (`uses: actions/checkout@...`) `pkg:github/<owner>/<repo>@<version>` purls,
  // and OSV-Scanner looks every pkg:github purl up in OSV's "GitHub Actions" database. Without this mapping that
  // database was never downloaded, so every repository with a workflow reported "GitHub Actions" as unchecked.
  github: "GitHub Actions",
  golang: "Go",
  hackage: "Hackage",
  hex: "Hex",
  julia: "Julia",
  maven: "Maven",
  npm: "npm",
  nuget: "NuGet",
  opam: "opam",
  pub: "Pub",
  pypi: "PyPI",
  swift: "SwiftURL",
};

/** OS package types: the namespace names the distribution. */
const BY_NAMESPACE: Record<string, Record<string, string>> = {
  apk: { alpine: "Alpine", wolfi: "Wolfi", chainguard: "Chainguard" },
  deb: { debian: "Debian", ubuntu: "Ubuntu" },
  rpm: {
    almalinux: "AlmaLinux",
    "azure-linux": "Azure Linux",
    mageia: "Mageia",
    openeuler: "openEuler",
    opensuse: "openSUSE",
    redhat: "Red Hat",
    "rocky-linux": "Rocky Linux",
    suse: "SUSE",
  },
};

/** The OSV ecosystem of a purl, or undefined if this mapping does not know it. */
export function ecosystemOfPurl(purl: string): string | undefined {
  const match = /^pkg:([A-Za-z0-9.+-]+)\/([^@?#]*)/.exec(purl.trim());
  if (!match) return undefined;
  const type = match[1]!.toLowerCase();
  const direct = BY_TYPE[type];
  if (direct) return direct;
  const byNamespace = BY_NAMESPACE[type];
  if (!byNamespace) return undefined;
  const namespace = safeDecode(match[2]!.split("/")[0] ?? "").toLowerCase();
  return byNamespace[namespace];
}

function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** Every OSV ecosystem among the SBOM's components (nested components included), sorted. */
export function ecosystemsInSbom(sbom: Record<string, unknown>): string[] {
  const found = new Set<string>();
  const stack: unknown[] = [sbom.components];
  while (stack.length > 0) {
    const list = stack.pop();
    if (!Array.isArray(list)) continue;
    for (const component of list) {
      if (!isRecord(component)) continue;
      if (typeof component.purl === "string") {
        const ecosystem = ecosystemOfPurl(component.purl);
        if (ecosystem) found.add(ecosystem);
      }
      if (component.components !== undefined) stack.push(component.components);
    }
  }
  return [...found].sort();
}

/**
 * The package names among the SBOM's components (nested ones included), by OSV ecosystem: each purl's name (its last
 * path segment, decoded) and the component's own name. Used to cut a large database down to the advisories that name
 * them (osv-subset.ts), so both spellings are kept.
 */
export function packageNamesInSbom(sbom: Record<string, unknown>): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>();
  const stack: unknown[] = [sbom.components];
  while (stack.length > 0) {
    const list = stack.pop();
    if (!Array.isArray(list)) continue;
    for (const component of list) {
      if (!isRecord(component)) continue;
      if (typeof component.purl === "string") {
        const ecosystem = ecosystemOfPurl(component.purl);
        if (ecosystem) {
          const names = found.get(ecosystem) ?? new Set<string>();
          const path = /^pkg:[A-Za-z0-9.+-]+\/([^@?#]*)/.exec(component.purl.trim())?.[1] ?? "";
          const last = path.split("/").filter(Boolean).pop();
          if (last) names.add(safeDecode(last));
          if (typeof component.name === "string" && component.name !== "") names.add(component.name);
          found.set(ecosystem, names);
        }
      }
      if (component.components !== undefined) stack.push(component.components);
    }
  }
  return found;
}
