// Package URLs (purls): how appsec names a package and a package version (docs/appsec-identities.md, "Packages").
//
// Normalising is done by packageurl-js, the purl project's own library, because the rules differ by type (npm and
// PyPI names are lowercased, PyPI's "_" becomes "-", qualifiers are sorted, and so on). The library is pinned to an
// exact version: a change in how it normalises would change SBOM content hashes, so an upgrade must pass the
// normalisation tests in test/dependencies-purl.test.ts first.

import { PackageURL } from "packageurl-js";

/**
 * Qualifiers that change which advisories apply, so they are part of a package version's key. An OS package's
 * distribution is the case the identities doc names (`pkg:deb/debian/openssl@3.0.11?distro=debian-12`). Every other
 * qualifier (`arch`, Maven's `type` and `classifier`, download URLs) is kept in the full purl as data.
 */
export const KEY_QUALIFIERS: readonly string[] = ["distro"];

export interface ParsedPurl {
  /** The whole purl, normalised: every qualifier, sorted, and any subpath. */
  purl: string;
  /** The package: type, namespace and name, without version, qualifiers or subpath. "Which repos use X?" */
  package: string;
  /** The package version: the package plus its version and `KEY_QUALIFIERS`. What advisories are matched against. */
  packageVersion: string;
  type: string;
  namespace: string | null;
  name: string;
  version: string | null;
  qualifiers: Record<string, string>;
  /** OSV's base ecosystem (`npm`, `PyPI`, `Debian`, ...), when the purl type has one. */
  ecosystem: string | null;
}

/** "scheme://user:secret@host" → "scheme://redacted@host". */
const URL_USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)([^\s/?#@]+)@/gi;
/** The same, percent-encoded, as a URL sits inside a purl qualifier: "https%3A%2F%2Fuser%3Asecret%40host". */
const ENCODED_URL_USERINFO = /\b([a-z][a-z0-9+.-]*%3A%2F%2F)((?:(?!%40|%2F|[\s/?#@&]).)+)%40/gi;

/**
 * `text` with the user name and password taken out of every URL in it, plain or percent-encoded. SBOMs carry URLs
 * (download locations, registries, VCS remotes, purl qualifiers) that can hold a token as their user info, and
 * appsec never stores secret values. `git@`, the ssh convention, is not a secret and is kept.
 */
export function redactUrlCredentials(text: string): string {
  return text
    .replace(URL_USERINFO, (_all, scheme: string, userinfo: string) => `${scheme}${userinfo === "git" ? "git" : "redacted"}@`)
    .replace(ENCODED_URL_USERINFO, (_all, scheme: string, userinfo: string) => `${scheme}${userinfo === "git" ? "git" : "redacted"}%40`);
}

/** The purl, parsed and normalised, or null if it is not a purl packageurl-js can read. */
export function parsePurl(text: string): ParsedPurl | null {
  let parsed: PackageURL;
  try {
    parsed = PackageURL.fromString(text.trim());
  } catch {
    return null;
  }
  if (!parsed.type || !parsed.name) return null;
  const namespace = parsed.namespace ?? null;
  const version = parsed.version ?? null;
  const qualifiers: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed.qualifiers ?? {})) {
    if (typeof value === "string" && value !== "") qualifiers[key] = redactUrlCredentials(value);
  }
  const keyQualifiers = Object.fromEntries(Object.entries(qualifiers).filter(([key]) => KEY_QUALIFIERS.includes(key)));
  const build = (withVersion: boolean, quals: Record<string, string> | undefined, subpath: string | undefined) =>
    new PackageURL(parsed.type, namespace, parsed.name, withVersion ? version : undefined, quals && Object.keys(quals).length > 0 ? quals : undefined, subpath).toString();
  try {
    return {
      purl: build(true, qualifiers, parsed.subpath),
      package: build(false, undefined, undefined),
      packageVersion: build(true, keyQualifiers, undefined),
      type: parsed.type,
      namespace,
      name: parsed.name,
      version,
      qualifiers,
      ecosystem: ecosystemOf(parsed.type, namespace),
    };
  } catch {
    // The library refuses to build some purls it parsed (a type's required namespace, say): treat as unreadable.
    return null;
  }
}

// purl type → OSV ecosystem. The same table as the scan runner's apps/scan-runner/src/ecosystems.ts, which decides
// which OSV databases a match run downloads; keep the two in step.
const BY_TYPE: Record<string, string> = {
  bitnami: "Bitnami",
  cargo: "crates.io",
  composer: "Packagist",
  cran: "CRAN",
  gem: "RubyGems",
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

function ecosystemOf(type: string, namespace: string | null): string | null {
  const direct = BY_TYPE[type];
  if (direct) return direct;
  const byNamespace = BY_NAMESPACE[type];
  if (!byNamespace || namespace === null) return null;
  return byNamespace[namespace.toLowerCase()] ?? null;
}

/** The base of an OSV ecosystem name: `Debian:12` → `Debian`. */
export function baseEcosystem(ecosystem: string): string {
  const colon = ecosystem.indexOf(":");
  return colon === -1 ? ecosystem : ecosystem.slice(0, colon);
}

/** How OSV names the package a purl points at: npm's `@scope/name`, Maven's `group:artifact`, Go's module path. */
export function osvPackageName(purl: Pick<ParsedPurl, "type" | "namespace" | "name">): string {
  if (purl.namespace === null) return purl.name;
  if (purl.type === "maven") return `${purl.namespace}:${purl.name}`;
  // OS packages: the namespace is the distribution, not part of the name.
  if (purl.type in BY_NAMESPACE) return purl.name;
  return `${purl.namespace}/${purl.name}`;
}

/**
 * A key for telling whether a package the matcher reported (OSV ecosystem, name, version) is a given SBOM
 * component. Names are compared case-insensitively, PyPI's the way PEP 503 normalises them, and a Go version's
 * leading "v" is ignored, because OSV-Scanner's output names packages as OSV does, not by purl.
 */
export function osvPackageKey(ecosystem: string, name: string, version: string): string {
  const base = baseEcosystem(ecosystem);
  let normalisedName = name.toLowerCase();
  if (base === "PyPI") normalisedName = normalisedName.replace(/[-_.]+/g, "-");
  const normalisedVersion = base === "Go" ? version.replace(/^v/, "") : version;
  return `${base.toLowerCase()}\u0000${normalisedName}\u0000${normalisedVersion}`;
}

/**
 * The `osvPackageKey` of the package a purl names, or null when the purl cannot be read or has no ecosystem or version:
 * how a package the matcher reported is told to be a given SBOM component.
 */
export function purlOsvKey(purl: string): string | null {
  const parsed = parsePurl(purl);
  if (parsed === null || parsed.ecosystem === null || parsed.version === null) return null;
  return osvPackageKey(parsed.ecosystem, osvPackageName(parsed), parsed.version);
}
