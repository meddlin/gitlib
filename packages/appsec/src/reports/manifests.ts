// Does a manifest list a package version? For "since when" (E5 step 6): walking back the default branch, gitlib reads
// the manifest an SBOM component was found in (its Syft location, such as /package-lock.json) at each earlier commit,
// from the git object store, and asks this.
//
// Each reader understands one kind of file well enough to answer exactly, by name and version as the file lists them,
// never by searching the text for the version: "4.17.20" in a lockfile can belong to any package. A kind of file there
// is no reader for gets `null` ("can't tell"), and "since when" then says so instead of guessing.

/** The package to look for: as Syft named it in the SBOM, which is how the manifest names it. */
export interface ManifestPackage {
  /** OSV's base ecosystem of the component (`npm`, `PyPI`, `Go`, ...), when known. */
  ecosystem: string | null;
  name: string;
  version: string;
}

export const MANIFEST_KINDS = [
  "package-lock",
  "yarn-lock",
  "pnpm-lock",
  "package-json",
  "requirements",
  "pipfile-lock",
  "python-lock",
  "cargo-lock",
  "go-mod",
  "go-sum",
  "gemfile-lock",
  "composer-lock",
] as const;
export type ManifestKind = (typeof MANIFEST_KINDS)[number];

const baseName = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/** The kind of manifest at `path`, or null when gitlib has no reader for it (pom.xml, a .jar, a binary). */
export function manifestKind(path: string): ManifestKind | null {
  const name = baseName(path);
  switch (name) {
    case "package-lock.json":
    case "npm-shrinkwrap.json":
      return "package-lock";
    case "yarn.lock":
      return "yarn-lock";
    case "pnpm-lock.yaml":
      return "pnpm-lock";
    case "package.json":
      return "package-json";
    case "Pipfile.lock":
      return "pipfile-lock";
    case "poetry.lock":
    case "uv.lock":
    case "pdm.lock":
      return "python-lock";
    case "Cargo.lock":
      return "cargo-lock";
    case "go.mod":
      return "go-mod";
    case "go.sum":
      return "go-sum";
    case "Gemfile.lock":
      return "gemfile-lock";
    case "composer.lock":
      return "composer-lock";
  }
  // Syft reads requirements.txt, requirements-dev.txt, dev-requirements.txt and the like.
  if (/requirements.*\.txt$/i.test(name)) return "requirements";
  return null;
}

/** PEP 503: case and runs of `-`, `_` and `.` do not matter in a Python distribution's name. */
const pythonName = (name: string): string => name.toLowerCase().replace(/[-_.]+/g, "-");
/** Go module versions are `v1.2.3` in go.mod and sometimes `1.2.3` elsewhere. */
const goVersion = (version: string): string => version.replace(/^v/, "");

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** package-lock.json and npm-shrinkwrap.json: lockfile v2/v3 `packages` ("node_modules/<name>") and v1 `dependencies`. */
function packageLockHas(text: string, pkg: ManifestPackage): boolean {
  const data = parseJson(text);
  if (!isRecord(data)) return false;
  if (isRecord(data.packages)) {
    for (const [key, entry] of Object.entries(data.packages)) {
      if (key === "" || !isRecord(entry)) continue;
      const at = key.lastIndexOf("node_modules/");
      const name = typeof entry.name === "string" ? entry.name : at === -1 ? null : key.slice(at + "node_modules/".length);
      if (name === pkg.name && entry.version === pkg.version) return true;
    }
  }
  const walk = (dependencies: unknown): boolean => {
    if (!isRecord(dependencies)) return false;
    for (const [name, entry] of Object.entries(dependencies)) {
      if (!isRecord(entry)) continue;
      if (name === pkg.name && entry.version === pkg.version) return true;
      if (walk(entry.dependencies)) return true;
    }
    return false;
  };
  return walk(data.dependencies);
}

/** The package name of a yarn.lock specifier: `lodash@^4.17.0`, `@babel/core@npm:^7.0.0`, `resolve@patch:resolve@...`. */
function yarnSpecName(spec: string): string {
  const at = spec.indexOf("@", spec.startsWith("@") ? 1 : 0);
  return at === -1 ? spec : spec.slice(0, at);
}

/** yarn.lock, classic (`version "1.2.3"`) and Berry (`version: 1.2.3`): an entry header names the package. */
function yarnLockHas(text: string, pkg: ManifestPackage): boolean {
  let names: string[] = [];
  for (const line of text.split("\n")) {
    if (line === "" || line.startsWith("#")) continue;
    if (!/^\s/.test(line)) {
      names = line.trimEnd().endsWith(":")
        ? line
            .trimEnd()
            .slice(0, -1)
            .split(",")
            .map((spec) => yarnSpecName(spec.trim().replace(/^"|"$/g, "")))
        : [];
      continue;
    }
    const version = /^\s+version:?\s+"?([^"\s]+)"?\s*$/.exec(line)?.[1];
    if (version !== undefined && version === pkg.version && names.includes(pkg.name)) return true;
  }
  return false;
}

/**
 * pnpm-lock.yaml: the keys under `packages:` (and v9's `snapshots:`). v5 writes `/name/1.2.3`, v6 `/name@1.2.3`, v9
 * `name@1.2.3`; peers follow as `_peer@1.0.0` (v5) or `(peer@1.0.0)` (v6 and later).
 */
function pnpmLockHas(text: string, pkg: ManifestPackage): boolean {
  const prefixes = [`${pkg.name}@${pkg.version}`, `${pkg.name}/${pkg.version}`];
  let section = "";
  for (const line of text.split("\n")) {
    if (/^\S.*:\s*$/.test(line)) {
      section = line.trim().slice(0, -1);
      continue;
    }
    if (section !== "packages" && section !== "snapshots") continue;
    const key = /^ {2}(['"]?)(\S.*?)\1:\s*(?:\{.*\})?\s*$/.exec(line)?.[2];
    if (key === undefined) continue;
    const bare = key.replace(/^\//, "");
    if (prefixes.some((prefix) => bare === prefix || bare.startsWith(`${prefix}(`) || bare.startsWith(`${prefix}_`))) return true;
  }
  return false;
}

/** A package.json is one package (an installed one under node_modules, or the project itself). */
function packageJsonHas(text: string, pkg: ManifestPackage): boolean {
  const data = parseJson(text);
  return isRecord(data) && data.name === pkg.name && data.version === pkg.version;
}

/** requirements.txt: `name==1.2.3` (or `===`), with extras, markers, hashes and comments around it. */
function requirementsHas(text: string, pkg: ManifestPackage): boolean {
  const want = pythonName(pkg.name);
  for (const line of text.replace(/\\\r?\n/g, " ").split("\n")) {
    const match = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[[^\]]*\])?\s*===?\s*([A-Za-z0-9!+._-]+)/.exec(line);
    if (match && pythonName(match[1]!) === want && match[2]!.toLowerCase() === pkg.version.toLowerCase()) return true;
  }
  return false;
}

/** Pipfile.lock: `default` and `develop`, each name → { version: "==1.2.3" }. */
function pipfileLockHas(text: string, pkg: ManifestPackage): boolean {
  const data = parseJson(text);
  if (!isRecord(data)) return false;
  const want = pythonName(pkg.name);
  for (const section of ["default", "develop"]) {
    const entries = data[section];
    if (!isRecord(entries)) continue;
    for (const [name, entry] of Object.entries(entries)) {
      if (pythonName(name) !== want || !isRecord(entry) || typeof entry.version !== "string") continue;
      if (entry.version.replace(/^===?/, "") === pkg.version) return true;
    }
  }
  return false;
}

/**
 * TOML lockfiles with a `[[package]]` table per package and `name = "..."` and `version = "..."` in it: Cargo.lock,
 * poetry.lock, uv.lock, pdm.lock. Subtables (`[package.dependencies]`) end the package's own keys.
 */
function tomlPackagesHave(text: string, pkg: ManifestPackage, sameName: (a: string, b: string) => boolean): boolean {
  let inPackage = false;
  let name: string | null = null;
  let version: string | null = null;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("[")) {
      inPackage = line === "[[package]]";
      name = null;
      version = null;
      continue;
    }
    if (!inPackage) continue;
    const pair = /^(name|version)\s*=\s*"([^"]*)"/.exec(line);
    if (!pair) continue;
    if (pair[1] === "name") name = pair[2]!;
    else version = pair[2]!;
    if (name !== null && version !== null && sameName(name, pkg.name) && version === pkg.version) return true;
  }
  return false;
}

/** go.mod: modules in `require` lines and blocks (`replace` targets are left out: they say where code comes from). */
function goModHas(text: string, pkg: ManifestPackage): boolean {
  let inRequire = false;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\/\/.*$/, "").trim();
    if (line === "") continue;
    if (inRequire) {
      if (line === ")") {
        inRequire = false;
        continue;
      }
    } else if (/^require\s*\($/.test(line)) {
      inRequire = true;
      continue;
    }
    const match = inRequire ? /^(\S+)\s+(\S+)$/.exec(line) : /^require\s+(\S+)\s+(\S+)$/.exec(line);
    if (match && match[1] === pkg.name && goVersion(match[2]!) === goVersion(pkg.version)) return true;
  }
  return false;
}

/** go.sum: `module v1.2.3 h1:...` and `module v1.2.3/go.mod h1:...`. */
function goSumHas(text: string, pkg: ManifestPackage): boolean {
  for (const line of text.split("\n")) {
    const match = /^(\S+) (v[^\s/]+)(?:\/go\.mod)? h1:/.exec(line);
    if (match && match[1] === pkg.name && goVersion(match[2]!) === goVersion(pkg.version)) return true;
  }
  return false;
}

/** Gemfile.lock: the gems under `specs:`, as `    name (1.2.3)` or with a platform, `    name (1.2.3-x86_64-linux)`. */
function gemfileLockHas(text: string, pkg: ManifestPackage): boolean {
  for (const line of text.split("\n")) {
    const match = /^ {4}(\S+) \(([^)]+)\)\s*$/.exec(line);
    if (!match || match[1] !== pkg.name) continue;
    const version = match[2]!;
    if (version === pkg.version || version.startsWith(`${pkg.version}-`)) return true;
  }
  return false;
}

/** composer.lock: `packages` and `packages-dev`, each { name, version }; versions may carry a `v`. */
function composerLockHas(text: string, pkg: ManifestPackage): boolean {
  const data = parseJson(text);
  if (!isRecord(data)) return false;
  const want = pkg.name.toLowerCase();
  for (const section of ["packages", "packages-dev"]) {
    const list = data[section];
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (!isRecord(entry) || typeof entry.name !== "string" || typeof entry.version !== "string") continue;
      if (entry.name.toLowerCase() === want && entry.version.replace(/^v/, "") === pkg.version.replace(/^v/, "")) return true;
    }
  }
  return false;
}

/**
 * Whether the manifest at `path`, with content `text`, lists `pkg` at its version: true or false, or null when gitlib
 * has no reader for this kind of file. A file that cannot be read as its kind lists nothing (false).
 */
export function manifestHasPackage(path: string, text: string, pkg: ManifestPackage): boolean | null {
  switch (manifestKind(path)) {
    case "package-lock":
      return packageLockHas(text, pkg);
    case "yarn-lock":
      return yarnLockHas(text, pkg);
    case "pnpm-lock":
      return pnpmLockHas(text, pkg);
    case "package-json":
      return packageJsonHas(text, pkg);
    case "requirements":
      return requirementsHas(text, pkg);
    case "pipfile-lock":
      return pipfileLockHas(text, pkg);
    case "python-lock":
      return tomlPackagesHave(text, pkg, (a, b) => pythonName(a) === pythonName(b));
    case "cargo-lock":
      return tomlPackagesHave(text, pkg, (a, b) => a === b);
    case "go-mod":
      return goModHas(text, pkg);
    case "go-sum":
      return goSumHas(text, pkg);
    case "gemfile-lock":
      return gemfileLockHas(text, pkg);
    case "composer-lock":
      return composerLockHas(text, pkg);
    case null:
      return null;
  }
}
