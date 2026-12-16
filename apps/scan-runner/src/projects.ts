// Which packages in Syft's output are the scanned repository's own: a lockfile's root project, a workspace member, or
// a package built from a directory of the tree rather than fetched from a registry or VCS.
//
// Syft lists these as ordinary `library` components (a package-lock.json with `"name": "api"` gives `pkg:npm/api@1.0.0`),
// and OSV-Scanner looks them up like any other package, so an unrelated public package with the same name and version
// would be reported against the repository's own code. OSV's npm data alone holds tens of thousands of malicious-package
// (MAL-) advisories that cover every version of a name, and dependency-confusion squats copy internal names on purpose.
//
// Syft 1.57.2's CycloneDX output does not say which components these are (the npm root and its dependencies carry the
// same properties, and the dependency graph has gaps), so the runner asks Syft for its own JSON in the same run and
// reads what each cataloger recorded. Where Syft dropped the information (npm and Bundler lockfiles), the lockfile
// itself is read. Each component found is marked with the `gitlib:package:project` property, its value saying why;
// gitlib keeps it in the SBOM and leaves it out of matching. Anything not recognised here stays an ordinary package:
// when in doubt, a component is matched.

import { posix } from "node:path";
import { isRecord, PROJECT_PROPERTY, type CycloneDxDocument } from "./contract.js";

/** Reads a file of the scanned tree by the path Syft gives (`/services/api/package-lock.json`); null when it cannot. */
export type ReadTreeFile = (path: string) => Promise<string | null>;

interface Artifact {
  id: string;
  name: string;
  version: string;
  foundBy: string;
  metadataType: string;
  metadata: Record<string, unknown>;
  /** The first location: the lockfile or manifest Syft read. */
  path: string;
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");

function artifactsOf(syftJson: unknown): Artifact[] {
  if (!isRecord(syftJson) || !Array.isArray(syftJson.artifacts)) return [];
  const found: Artifact[] = [];
  for (const raw of syftJson.artifacts) {
    if (!isRecord(raw) || typeof raw.id !== "string" || raw.id === "") continue;
    const location = Array.isArray(raw.locations) ? raw.locations.find(isRecord) : undefined;
    found.push({
      id: raw.id,
      name: text(raw.name),
      version: text(raw.version),
      foundBy: text(raw.foundBy),
      metadataType: text(raw.metadataType),
      metadata: isRecord(raw.metadata) ? raw.metadata : {},
      path: location ? text(location.path) : "",
    });
  }
  return found;
}

const URL_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const ARCHIVE = /\.(tgz|tar|tar\.gz|tar\.bz2|tar\.xz|zip|whl|egg|gem|crate|nupkg|jar)$/i;

/** A relative or absolute directory path, not a URL and not an archive file. */
const isLocalDirectory = (value: string): boolean => value !== "" && !URL_SCHEME.test(value) && !ARCHIVE.test(value);

/** `name@version` keys, with a missing version also matching Syft's `UNKNOWN`. */
const nameVersion = (name: string, version: string) => `${name}\u0000${version === "UNKNOWN" ? "" : version}`;

// ---- package-lock.json ----

interface PackageLockLocals {
  /** Entries for a directory of the tree: the root (`""`), workspace members and `file:` directories. */
  local: Set<string>;
  /** `link` entries (`node_modules/web` -> `packages/web`), by name and target, as Syft names them. */
  links: Set<string>;
}

/** Syft's name for a `packages` key without a `name`: the part after the last `node_modules/`. */
const nameFromLockPath = (key: string): string => key.split("node_modules/").at(-1) ?? key;

/** The repository's own entries of a package-lock.json (v2 and v3; v1 lists no root, and Syft emits none). */
export function packageLockLocals(lockText: string): PackageLockLocals {
  const out: PackageLockLocals = { local: new Set(), links: new Set() };
  let lock: unknown;
  try {
    lock = JSON.parse(lockText);
  } catch {
    return out;
  }
  if (!isRecord(lock) || !isRecord(lock.packages)) return out;
  for (const [key, entry] of Object.entries(lock.packages)) {
    if (!isRecord(entry)) continue;
    const name = text(entry.name) || (key === "" ? text(lock.name) : nameFromLockPath(key));
    if (name === "") continue;
    if (entry.link === true) {
      out.links.add(`${name}\u0000${text(entry.resolved)}`);
    } else if (!/(^|\/)node_modules\//.test(key)) {
      // Installed packages, bundled ones included, all sit under some node_modules/; anything else is a directory of
      // the tree itself.
      out.local.add(nameVersion(name, text(entry.version)));
    }
  }
  return out;
}

// ---- Gemfile.lock ----

/** Specs of a Gemfile.lock's PATH sections (gems Bundler builds from a directory), with each section's directory. */
export function gemfileLockPathSpecs(lockText: string): { name: string; version: string; remote: string }[] {
  const specs: { name: string; version: string; remote: string }[] = [];
  let section = "";
  let remote = "";
  for (const line of lockText.split(/\r?\n/)) {
    if (/^\S/.test(line)) {
      section = line.trim();
      remote = "";
      continue;
    }
    if (section !== "PATH") continue;
    const remoteMatch = /^ {2}remote: (.+)$/.exec(line);
    if (remoteMatch) remote = remoteMatch[1]!.trim();
    // Specs are indented four spaces; their own dependencies six.
    const spec = /^ {4}([^\s(]+) \(([^)]+)\)$/.exec(line);
    if (spec) specs.push({ name: spec[1]!, version: spec[2]!, remote });
  }
  return specs;
}

// ---- the rules ----

/** Per cataloger, the evidence that an artifact is the project itself, or null. Rules that need a file get it read. */
async function evidenceFor(artifact: Artifact, files: TreeFiles): Promise<string | null> {
  const { metadata } = artifact;
  switch (artifact.metadataType) {
    case "javascript-npm-package-lock-entry": {
      const locals = await files.packageLock(artifact.path);
      if (locals.local.has(nameVersion(artifact.name, artifact.version))) return "package-lock.json: the root project, a workspace or a local directory";
      if (locals.links.has(`${artifact.name}\u0000${text(metadata.resolved)}`)) return "package-lock.json: a link to a local directory";
      return null;
    }
    case "javascript-yarn-lock-entry": {
      // Yarn Berry resolutions: `web@workspace:packages/web`, `x@portal:../x`, `x@link:../x`, `x@file:../x`.
      const protocol = /^(?:@[^@/]+\/)?[^@]+@(workspace|portal|link|file):(.*)$/.exec(text(metadata.resolved));
      if (!protocol || (protocol[1] === "file" && !isLocalDirectory(protocol[2]!))) return null;
      return `yarn.lock: a ${protocol[1]}: resolution`;
    }
    case "python-uv-lock-entry":
    case "python-poetry-lock-entry":
      // Syft's `index` is the source: an index URL, a git URL, a wheel or sdist path, or the directory of a
      // `virtual`, `editable` or `directory` source (`.` for the root project).
      return isLocalDirectory(text(metadata.index)) ? `${posix.basename(artifact.path)}: built from a local directory` : null;
    case "java-archive":
      // The pom cataloger gives the pom's own project `pomProject`, and its dependencies `pomProperties`.
      return artifact.foundBy === "java-pom-cataloger" && isRecord(metadata.pomProject) ? "pom.xml: the pom's own project" : null;
    case "dotnet-deps-entry":
      return metadata.type === "project" ? ".deps.json: a project, not a package" : null;
    case "rust-cargo-lock-entry":
      // Crates from a registry or git have a source; path crates (the root, workspace members) have none.
      return text(metadata.source) === "" ? "Cargo.lock: a path crate, with no source" : null;
    case "php-composer-lock-entry":
      return isRecord(metadata.dist) && metadata.dist.type === "path" ? "composer.lock: a path repository" : null;
    case "ruby-gemspec":
      // A .gemspec is also found in installed gems (vendor/bundle/.../specifications), so only one a Gemfile.lock
      // builds from its own directory counts.
      return (await files.bundlerPathGems()).has(`${posix.dirname(artifact.path)}\u0000${artifact.name}\u0000${artifact.version}`)
        ? "gemspec: built by a Gemfile.lock PATH section"
        : null;
    default:
      if (artifact.foundBy === "ruby-gemfile-cataloger") {
        // Syft keeps no metadata for Gemfile.lock entries; the lockfile says which section each came from.
        const specs = await files.gemfileLock(artifact.path);
        return specs.some((spec) => spec.name === artifact.name && spec.version === artifact.version) ? "Gemfile.lock: a PATH gem" : null;
      }
      return null;
  }
}

/** Lockfiles read for the rules, each once. */
class TreeFiles {
  private readonly packageLocks = new Map<string, Promise<PackageLockLocals>>();
  private readonly gemfileLocks = new Map<string, Promise<ReturnType<typeof gemfileLockPathSpecs>>>();
  private pathGems: Promise<Set<string>> | null = null;

  constructor(
    private readonly read: ReadTreeFile,
    private readonly gemfileLockPaths: readonly string[],
  ) {}

  packageLock(path: string): Promise<PackageLockLocals> {
    let found = this.packageLocks.get(path);
    if (!found) {
      found = this.read(path).then((content) => (content === null ? { local: new Set<string>(), links: new Set<string>() } : packageLockLocals(content)));
      this.packageLocks.set(path, found);
    }
    return found;
  }

  gemfileLock(path: string): Promise<ReturnType<typeof gemfileLockPathSpecs>> {
    let found = this.gemfileLocks.get(path);
    if (!found) {
      found = this.read(path).then((content) => (content === null ? [] : gemfileLockPathSpecs(content)));
      this.gemfileLocks.set(path, found);
    }
    return found;
  }

  /** Every PATH gem of every Gemfile.lock Syft read, as `directory \0 name \0 version`. */
  bundlerPathGems(): Promise<Set<string>> {
    this.pathGems ??= (async () => {
      const gems = new Set<string>();
      for (const lockPath of this.gemfileLockPaths) {
        for (const spec of await this.gemfileLock(lockPath)) {
          if (spec.remote === "" || URL_SCHEME.test(spec.remote)) continue;
          gems.add(`${posix.join(posix.dirname(lockPath), spec.remote)}\u0000${spec.name}\u0000${spec.version}`);
        }
      }
      return gems;
    })();
    return this.pathGems;
  }
}

/**
 * The Syft package ids (as in syft-json's `artifacts[].id`) of the repository's own packages, each with the evidence.
 * `read` gives the lockfiles some rules need; a file it cannot give only means its packages stay ordinary.
 */
export async function findProjectPackages(syftJson: unknown, read: ReadTreeFile): Promise<Map<string, string>> {
  const artifacts = artifactsOf(syftJson);
  const gemfileLocks = [...new Set(artifacts.filter((a) => a.foundBy === "ruby-gemfile-cataloger" && a.path !== "").map((a) => a.path))];
  const files = new TreeFiles(read, gemfileLocks);
  const found = new Map<string, string>();
  for (const artifact of artifacts) {
    const evidence = await evidenceFor(artifact, files);
    if (evidence !== null) found.set(artifact.id, evidence);
  }
  return found;
}

/** Syft's package id in a CycloneDX bom-ref: `pkg:npm/api@1.0.0?package-id=f778da1291c6876d`, or the bare id. */
export function packageIdOfBomRef(bomRef: string): string {
  return /[?&]package-id=([^&#]+)/.exec(bomRef)?.[1] ?? bomRef;
}

/**
 * Adds `PROJECT_PROPERTY` to every component (nested ones included) whose package id is in `projects`, in place, and
 * returns how many it marked. A component already marked is left as it is.
 */
export function markProjectComponents(document: CycloneDxDocument, projects: ReadonlyMap<string, string>): number {
  let marked = 0;
  const visit = (list: unknown) => {
    if (!Array.isArray(list)) return;
    for (const component of list) {
      if (!isRecord(component)) continue;
      const evidence = typeof component["bom-ref"] === "string" ? projects.get(packageIdOfBomRef(component["bom-ref"])) : undefined;
      if (evidence !== undefined) {
        const properties = Array.isArray(component.properties) ? component.properties : [];
        if (!properties.some((property) => isRecord(property) && property.name === PROJECT_PROPERTY)) {
          component.properties = [...properties, { name: PROJECT_PROPERTY, value: evidence }];
          marked++;
        }
      }
      visit(component.components);
    }
  };
  visit(document.components);
  return marked;
}
