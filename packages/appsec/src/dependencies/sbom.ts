// SBOMs stored once per content (docs/appsec-identities.md, "SBOM"; docs/appsec-time-model.md, "SBOMs are stored once
// per content").
//
// Syft writes a new `serialNumber` and `metadata.timestamp` on every run, so the key is not a hash of the document
// but of its normalised component list: each package component as its normalised purl, name, version, hashes,
// locations, licences and whether it is the repository's own, sorted, so neither run-to-run noise nor component order
// changes it. The first document seen with a given content is kept for export. Linking an SBOM to the commits it was
// made from is a scan observation (E5b); `writeSbom` is what that scan calls inside its own recording.
//
// The repository's own packages (a lockfile's root project, workspace members, packages built from a directory of the
// tree) are marked by the scan runner with `PROJECT_PROPERTY`. They stay in the SBOM, but `documentForMatching` leaves
// them out of what OSV-Scanner sees: an advisory names a public package, and one that shares a name and version with
// the repository's own code is not about it.

import { createHash } from "node:crypto";
import type { SQLInputValue } from "node:sqlite";
import type { Actor, AppsecDatabase, FactWriter } from "../db/database.js";
import { asOfSql, type AsOfQuery } from "../db/facts.js";
import { isRecord, PROJECT_PROPERTY, type CycloneDxDocument, type SbomResult, type ToolInfo } from "../scan-runner/contract.js";
import { parsePurl, redactUrlCredentials } from "./purl.js";
import { SBOM_COMPONENTS, SBOMS } from "./schema.js";

/**
 * The version of the normalisation below. Hashes made by different versions differ for the same content, so a change
 * to what is hashed must bump this; SBOMs already stored keep the hash they were stored under.
 *
 * 1: type, purl, name, version, hashes, locations, licences. 2: and whether the component is the repository's own.
 */
export const SBOM_NORMALISATION = 2;

/** CycloneDX component types Syft emits that are not packages: the scanned system, and files it hashed. */
export const NON_PACKAGE_COMPONENT_TYPES: readonly string[] = ["operating-system", "file"];

export interface ComponentHash {
  /** CycloneDX's algorithm name, upper case: `SHA-256`, `SHA-1`, ... */
  alg: string;
  /** Lower-case hex. */
  content: string;
}

/** One package component of an SBOM, normalised. */
export interface SbomComponent {
  /** Its place in the sorted list that was hashed. */
  position: number;
  /** CycloneDX's component type: `library`, `application`, `framework`, ... */
  type: string;
  /** The normalised purl, or null: then the component is unmatchable and counted in coverage. */
  purl: string | null;
  /** The purl without version or qualifiers. */
  package: string | null;
  /** The purl with its version and the qualifiers that change which advisories apply. */
  packageVersion: string | null;
  /** OSV's base ecosystem, when the purl type has one. */
  ecosystem: string | null;
  /** The purl Syft gave, when it could not be read. */
  rawPurl: string | null;
  name: string;
  version: string | null;
  hashes: ComponentHash[];
  /** Where Syft found it (its `syft:location:N:path` properties), such as a manifest or lockfile. */
  locations: string[];
  /** Licence ids, names or expressions. */
  licenses: string[];
  /**
   * True for the repository's own packages, which the scan runner marks (`PROJECT_PROPERTY`): a lockfile's root project,
   * a workspace member, a package built from a directory of the tree. Not matched, and not counted as unmatchable.
   */
  project: boolean;
}

export interface NormalisedSbom {
  /** SHA-256 of the normalised component list: the SBOM's key. */
  sha256: string;
  normalisation: number;
  specVersion: string | null;
  /** Package components, sorted; unmatchable ones and the repository's own included. */
  components: SbomComponent[];
  /** Components with no readable purl that are not the repository's own: packages gitlib cannot match. */
  unmatchableCount: number;
  /** The repository's own packages, which are not matched. */
  projectCount: number;
  /** Operating-system and file components, left out. */
  skippedCount: number;
  /** The document as it will be stored: unchanged but for credentials taken out of its URLs. */
  document: CycloneDxDocument;
}

const LOCATION_PROPERTY = /^syft:location:\d+:path$/;

const stringOrNull = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);
const sortedUnique = (values: Iterable<string>): string[] => [...new Set(values)].sort(compareText);
/** Code-unit order: the same on every machine, unlike localeCompare. */
const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** A copy of `value` with every string passed through `redactUrlCredentials`. */
function redactDeep(value: unknown): unknown {
  if (typeof value === "string") return redactUrlCredentials(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactDeep(item)]));
  return value;
}

function hashesOf(component: Record<string, unknown>): ComponentHash[] {
  if (!Array.isArray(component.hashes)) return [];
  const seen = new Map<string, ComponentHash>();
  for (const hash of component.hashes) {
    if (!isRecord(hash) || typeof hash.alg !== "string" || typeof hash.content !== "string" || hash.content === "") continue;
    const entry = { alg: hash.alg.toUpperCase(), content: hash.content.toLowerCase() };
    seen.set(`${entry.alg}:${entry.content}`, entry);
  }
  return [...seen.values()].sort((a, b) => compareText(a.alg, b.alg) || compareText(a.content, b.content));
}

function locationsOf(component: Record<string, unknown>): string[] {
  if (!Array.isArray(component.properties)) return [];
  const paths: string[] = [];
  for (const property of component.properties) {
    if (isRecord(property) && typeof property.name === "string" && LOCATION_PROPERTY.test(property.name) && typeof property.value === "string") {
      paths.push(property.value);
    }
  }
  return sortedUnique(paths);
}

/** True when the scan runner marked the component as one of the repository's own packages. */
export function isProjectComponent(component: Record<string, unknown>): boolean {
  return Array.isArray(component.properties) && component.properties.some((property) => isRecord(property) && property.name === PROJECT_PROPERTY);
}

function licensesOf(component: Record<string, unknown>): string[] {
  if (!Array.isArray(component.licenses)) return [];
  const found: string[] = [];
  for (const entry of component.licenses) {
    if (!isRecord(entry)) continue;
    const expression = stringOrNull(entry.expression);
    if (expression) found.push(expression);
    if (isRecord(entry.license)) {
      const name = stringOrNull(entry.license.id) ?? stringOrNull(entry.license.name);
      if (name) found.push(name);
    }
  }
  return sortedUnique(found);
}

/** Every component, nested ones included, depth first. */
function allComponents(document: Record<string, unknown>): Record<string, unknown>[] {
  const found: Record<string, unknown>[] = [];
  const visit = (list: unknown) => {
    if (!Array.isArray(list)) return;
    for (const component of list) {
      if (!isRecord(component)) continue;
      found.push(component);
      visit(component.components);
    }
  };
  visit(document.components);
  return found;
}

/**
 * Normalises a CycloneDX document and computes its content hash. Pure: nothing is stored.
 *
 * Hashed per package component: type, normalised purl (or the unreadable raw purl), name, version, hashes,
 * locations, licences and whether it is the repository's own. Not hashed: `serialNumber`, `metadata` (timestamp, tool,
 * the scanned source's name and commit), `bom-ref`s, the dependency graph and other properties (the evidence the runner
 * gave for a project component included). Locations are hashed because a dependency issue is one per manifest, so two
 * trees with the same packages in different manifests are different SBOMs. Whether a component is the repository's own
 * is hashed because it changes what is matched.
 */
export function normaliseSbom(input: CycloneDxDocument): NormalisedSbom {
  const document = redactDeep(input) as CycloneDxDocument;
  let skippedCount = 0;
  const entries: { text: string; component: Omit<SbomComponent, "position"> }[] = [];
  for (const raw of allComponents(document)) {
    const type = stringOrNull(raw.type) ?? "library";
    if (NON_PACKAGE_COMPONENT_TYPES.includes(type)) {
      skippedCount++;
      continue;
    }
    const purlText = stringOrNull(raw.purl);
    const parsed = purlText === null ? null : parsePurl(purlText);
    const hashed = {
      type,
      purl: parsed?.purl ?? null,
      rawPurl: parsed === null ? purlText : null,
      name: stringOrNull(raw.name) ?? parsed?.name ?? "",
      version: stringOrNull(raw.version),
      hashes: hashesOf(raw),
      locations: locationsOf(raw),
      licenses: licensesOf(raw),
      project: isProjectComponent(raw),
    };
    entries.push({
      // Object keys in a fixed order and every list sorted: this text is the same for the same content.
      text: JSON.stringify(hashed),
      component: {
        ...hashed,
        package: parsed?.package ?? null,
        packageVersion: parsed?.packageVersion ?? null,
        ecosystem: parsed?.ecosystem ?? null,
      },
    });
  }
  entries.sort((a, b) => compareText(a.text, b.text));
  const sha256 = createHash("sha256")
    .update(`gitlib-sbom-v${SBOM_NORMALISATION}\n`)
    .update(entries.map((entry) => entry.text).join("\n"))
    .digest("hex");
  const components = entries.map((entry, position) => ({ position, ...entry.component }));
  return {
    sha256,
    normalisation: SBOM_NORMALISATION,
    specVersion: stringOrNull(document.specVersion),
    components,
    unmatchableCount: components.filter((component) => component.purl === null && !component.project).length,
    projectCount: components.filter((component) => component.project).length,
    skippedCount,
    document,
  };
}

/**
 * The document OSV-Scanner is given for a match run: `document` without the repository's own packages, and without
 * the dependency graph's references to them. A project component's nested components, if any, take its place. Pure.
 */
export function documentForMatching(document: CycloneDxDocument): { document: CycloneDxDocument; projectCount: number } {
  const removed = new Set<string>();
  let projectCount = 0;
  const keep = (list: unknown): unknown => {
    if (!Array.isArray(list)) return list;
    return list.flatMap((component): unknown[] => {
      if (!isRecord(component)) return [component];
      const nested = keep(component.components);
      if (isProjectComponent(component)) {
        projectCount++;
        if (typeof component["bom-ref"] === "string") removed.add(component["bom-ref"]);
        return Array.isArray(nested) ? nested : [];
      }
      return [component.components === undefined ? component : { ...component, components: nested }];
    });
  };
  const components = keep(document.components);
  if (projectCount === 0) return { document, projectCount };
  const dependencies = Array.isArray(document.dependencies)
    ? document.dependencies.flatMap((entry): unknown[] => {
        if (!isRecord(entry)) return [entry];
        if (typeof entry.ref === "string" && removed.has(entry.ref)) return [];
        if (!Array.isArray(entry.dependsOn)) return [entry];
        return [{ ...entry, dependsOn: entry.dependsOn.filter((ref) => !(typeof ref === "string" && removed.has(ref))) }];
      })
    : document.dependencies;
  return {
    document: { ...document, components, ...(dependencies === undefined ? {} : { dependencies }) },
    projectCount,
  };
}

/** What storing an SBOM did. */
export interface StoredSbom {
  sha256: string;
  /** False when an SBOM with this content was already stored, so nothing was written. */
  stored: boolean;
  componentCount: number;
  unmatchableCount: number;
  projectCount: number;
  skippedCount: number;
}

/**
 * Stores a normalised SBOM in the recording `facts` belongs to, unless one with the same content is already stored.
 * For a scan's own recording (E5b): call it in the job's `finish`, then record the commit observation with the
 * returned hash.
 */
export function writeSbom(facts: FactWriter, sbom: NormalisedSbom, generator: ToolInfo): StoredSbom {
  const summary = {
    sha256: sbom.sha256,
    componentCount: sbom.components.length,
    unmatchableCount: sbom.unmatchableCount,
    projectCount: sbom.projectCount,
    skippedCount: sbom.skippedCount,
  };
  // Inside the recording's BEGIN IMMEDIATE transaction, so no other writer can store the same content in between.
  if (facts.db.prepare("SELECT 1 FROM sboms WHERE sha256 = ?").get(sbom.sha256)) return { ...summary, stored: false };
  facts.insert(SBOMS.table, {
    sha256: sbom.sha256,
    normalisation: sbom.normalisation,
    format: "cyclonedx-json",
    spec_version: sbom.specVersion,
    generator: generator.name,
    generator_version: generator.version,
    component_count: summary.componentCount,
    unmatchable_count: summary.unmatchableCount,
    project_count: summary.projectCount,
    skipped_count: summary.skippedCount,
    document: JSON.stringify(sbom.document),
  });
  for (const component of sbom.components) {
    facts.insert(SBOM_COMPONENTS.table, {
      sbom_sha256: sbom.sha256,
      position: component.position,
      component_type: component.type,
      purl: component.purl,
      package: component.package,
      package_version: component.packageVersion,
      ecosystem: component.ecosystem,
      raw_purl: component.rawPurl,
      name: component.name,
      version: component.version,
      hashes: JSON.stringify(component.hashes),
      locations: JSON.stringify(component.locations),
      licenses: JSON.stringify(component.licenses),
      project: component.project ? 1 : 0,
    });
  }
  return { ...summary, stored: true };
}

export interface StoreSbomOptions {
  /** Who stored it. Default: `scanner:<tool name>`, e.g. `scanner:syft`. */
  actor?: Actor;
}

/**
 * Stores the SBOM of a scan runner `sbom` job once per content and returns its hash. When the same content is
 * already stored nothing is written, not even a recording. Otherwise one `scan` recording holds the new SBOM. (Two
 * writers storing the same new content at the same moment can leave one recording that stored nothing; the SBOM is
 * still stored once.)
 */
export function storeSbom(db: AppsecDatabase, result: SbomResult, options: StoreSbomOptions = {}): StoredSbom {
  const sbom = normaliseSbom(result.sbom);
  const known = getSbom(db, sbom.sha256);
  if (known) {
    return {
      sha256: known.sha256,
      stored: false,
      componentCount: known.componentCount,
      unmatchableCount: known.unmatchableCount,
      projectCount: known.projectCount,
      skippedCount: known.skippedCount,
    };
  }
  return db.record(
    {
      kind: "scan",
      actor: options.actor ?? `scanner:${result.tool.name}`,
      source: `${result.tool.name} ${result.tool.version}`,
      detail: {
        jobId: result.jobId,
        sbom: sbom.sha256,
        components: sbom.components.length,
        unmatchable: sbom.unmatchableCount,
        ...(sbom.projectCount > 0 ? { projects: sbom.projectCount } : {}),
      },
    },
    (facts) => writeSbom(facts, sbom, result.tool),
  ).result;
}

/** A stored SBOM, without its document or components. */
export interface SbomRecord {
  sha256: string;
  normalisation: number;
  format: "cyclonedx-json";
  specVersion: string | null;
  generator: ToolInfo;
  componentCount: number;
  unmatchableCount: number;
  /** The repository's own packages, not matched. Always 0 for SBOMs of normalisation 1, which had no such mark. */
  projectCount: number;
  skippedCount: number;
  /** When gitlib first stored this content. */
  recordedAt: string;
  recordingId: number;
}

interface SbomRow {
  sha256: string;
  normalisation: number;
  format: string;
  spec_version: string | null;
  generator: string;
  generator_version: string;
  component_count: number;
  unmatchable_count: number;
  project_count: number;
  skipped_count: number;
  recorded_at: string;
  recording_id: number;
}

const SBOM_COLUMNS =
  "sha256, normalisation, format, spec_version, generator, generator_version, component_count, unmatchable_count, project_count, skipped_count, recorded_at, recording_id";

const toSbomRecord = (row: SbomRow): SbomRecord => ({
  sha256: row.sha256,
  normalisation: Number(row.normalisation),
  format: "cyclonedx-json",
  specVersion: row.spec_version,
  generator: { name: row.generator, version: row.generator_version },
  componentCount: Number(row.component_count),
  unmatchableCount: Number(row.unmatchable_count),
  projectCount: Number(row.project_count),
  skippedCount: Number(row.skipped_count),
  recordedAt: row.recorded_at,
  recordingId: Number(row.recording_id),
});

type AsOf = Pick<AsOfQuery, "asOf">;

function readSboms(db: AppsecDatabase, query: AsOf, keys?: Record<string, SQLInputValue>): SbomRecord[] {
  // Not SELECT *: the documents can be large, and listing SBOMs does not need them.
  const { sql, params: all } = asOfSql(SBOMS, { ...query, ...(keys ? { keys } : {}) });
  return db.read((conn) => (conn.prepare(`SELECT ${SBOM_COLUMNS} FROM (${sql})`).all(...all) as unknown as SbomRow[]).map(toSbomRecord));
}

/** The SBOM stored under `sha256`, if gitlib had stored it by `query.asOf` (default: now). */
export function getSbom(db: AppsecDatabase, sha256: string, query: AsOf = {}): SbomRecord | null {
  return readSboms(db, query, { sha256 })[0] ?? null;
}

/** Every SBOM stored by `query.asOf` (default: now), oldest first. */
export function listSboms(db: AppsecDatabase, query: AsOf = {}): SbomRecord[] {
  return readSboms(db, query).sort((a, b) => compareText(a.recordedAt, b.recordedAt) || compareText(a.sha256, b.sha256));
}

/** The document stored under `sha256` (credentials taken out of its URLs), or null. */
export function getSbomDocument(db: AppsecDatabase, sha256: string, query: AsOf = {}): CycloneDxDocument | null {
  const { sql, params } = asOfSql(SBOMS, { ...query, keys: { sha256 } });
  const row = db.read((conn) => conn.prepare(`SELECT document FROM (${sql})`).get(...params) as { document: string } | undefined);
  return row ? (JSON.parse(row.document) as CycloneDxDocument) : null;
}

interface ComponentRow {
  position: number;
  component_type: string;
  purl: string | null;
  package: string | null;
  package_version: string | null;
  ecosystem: string | null;
  raw_purl: string | null;
  name: string;
  version: string | null;
  hashes: string;
  locations: string;
  licenses: string;
  project: number;
}

/** The normalised component list of the SBOM stored under `sha256`, in order; empty if it is not stored. */
export function getSbomComponents(db: AppsecDatabase, sha256: string, query: AsOf = {}): SbomComponent[] {
  const rows = db.readAsOf<ComponentRow>(SBOM_COMPONENTS, { ...query, keys: { sbom_sha256: sha256 } });
  return rows
    .map((row) => ({
      position: Number(row.position),
      type: row.component_type,
      purl: row.purl,
      package: row.package,
      packageVersion: row.package_version,
      ecosystem: row.ecosystem,
      rawPurl: row.raw_purl,
      name: row.name,
      version: row.version,
      hashes: JSON.parse(row.hashes) as ComponentHash[],
      locations: JSON.parse(row.locations) as string[],
      licenses: JSON.parse(row.licenses) as string[],
      project: Number(row.project) === 1,
    }))
    .sort((a, b) => a.position - b.position);
}
