// SBOM exports (E7 step 5): a commit's or a base image's SBOM as CycloneDX (the document gitlib stored) or SPDX 2.3
// (made from the normalised component list). Every string goes through the export scrubber last (scrub.ts).
//
// CycloneDX is the stored document, which Syft wrote, with credentials already taken out of its URLs when it was
// stored. An SBOM is stored once per content, so the stored metadata names the first commit scanned with it; the export
// names the commit (or image) it was asked for in `metadata.component` instead, and records gitlib's content hash in
// `metadata.properties`. Nothing else is changed.
//
// SPDX 2.3 (JSON) has one package per component, with its purl as a package-manager reference, its hashes, licences
// (as an expression when every one reads as an SPDX licence id, else NOASSERTION with the names in a comment) and where
// it was found; the subject (the repository at the commit, or the image) DESCRIBES the document and CONTAINS each
// package. Its creation time is when gitlib stored the SBOM, so an export of the same SBOM is the same every time.

import type { CycloneDxDocument } from "../scan-runner/contract.js";
import { getSbom, getSbomComponents, getSbomDocument, type SbomComponent, type SbomRecord } from "../dependencies/sbom.js";
import { isRecord } from "../scan-runner/contract.js";
import { AppsecExportError } from "./sbom-view.js";
import type { ExportScrubber } from "./scrub.js";

/** The SBOM formats gitlib exports. */
export const SBOM_FORMATS = ["cyclonedx", "spdx"] as const;
export type SbomFormat = (typeof SBOM_FORMATS)[number];

export const isSbomFormat = (value: string): value is SbomFormat => (SBOM_FORMATS as readonly string[]).includes(value);

/** What an SBOM export is of: a commit of a repository, or a base image. */
export type SbomSubject = { kind: "commit"; repository: string; commit: string } | { kind: "image"; image: string; digest: string };

/** An export, ready to send: its text, a file name and a media type. */
export interface ExportFile {
  fileName: string;
  mediaType: string;
  text: string;
  /** Strings the scrubber withheld. */
  withheld: number;
}

/** The property names gitlib adds to an exported CycloneDX document's metadata. */
export const GITLIB_SBOM_PROPERTY = "gitlib:sbom:sha256";

const subjectName = (subject: SbomSubject) => (subject.kind === "commit" ? subject.repository : subject.image);
const subjectVersion = (subject: SbomSubject) => (subject.kind === "commit" ? subject.commit : subject.digest);

/** A file-name-safe form of `text`. */
export const fileSafe = (text: string): string => text.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "export";

function stored(db: Parameters<typeof getSbom>[0], sha256: string): SbomRecord {
  const record = getSbom(db, sha256);
  if (!record) throw new AppsecExportError(`gitlib has no SBOM sha256:${sha256.slice(0, 12)}.`);
  return record;
}

/** The stored CycloneDX document of SBOM `sha256`, naming `subject`, scrubbed. */
export function cycloneDxExport(db: Parameters<typeof getSbom>[0], sha256: string, subject: SbomSubject, scrub: ExportScrubber): ExportFile {
  stored(db, sha256);
  const document = getSbomDocument(db, sha256) as CycloneDxDocument;
  const metadata = isRecord(document.metadata) ? document.metadata : {};
  const component = isRecord(metadata.component) ? metadata.component : {};
  const properties = Array.isArray(metadata.properties) ? metadata.properties.filter((property) => !(isRecord(property) && property.name === GITLIB_SBOM_PROPERTY)) : [];
  const exported: CycloneDxDocument = {
    ...document,
    metadata: {
      ...metadata,
      component: {
        ...component,
        type: subject.kind === "commit" ? (typeof component.type === "string" ? component.type : "application") : "container",
        name: subjectName(subject),
        version: subjectVersion(subject),
      },
      properties: [...properties, { name: GITLIB_SBOM_PROPERTY, value: sha256 }],
    },
  };
  const before = scrub.withheld;
  const text = `${JSON.stringify(scrub.deep(exported), null, 2)}\n`;
  return {
    fileName: `${fileSafe(subjectName(subject))}-${fileSafe(subjectVersion(subject).replace(/^sha256:/, "")).slice(0, 12)}.cdx.json`,
    mediaType: "application/vnd.cyclonedx+json",
    text,
    withheld: scrub.withheld - before,
  };
}

const CHECKSUMS: Record<string, string> = {
  "SHA-1": "SHA1",
  "SHA-224": "SHA224",
  "SHA-256": "SHA256",
  "SHA-384": "SHA384",
  "SHA-512": "SHA512",
  "SHA3-256": "SHA3-256",
  "SHA3-384": "SHA3-384",
  "SHA3-512": "SHA3-512",
  "BLAKE2B-256": "BLAKE2b-256",
  "BLAKE2B-384": "BLAKE2b-384",
  "BLAKE2B-512": "BLAKE2b-512",
  BLAKE3: "BLAKE3",
  MD5: "MD5",
};

const PURPOSES: Record<string, string> = {
  library: "LIBRARY",
  application: "APPLICATION",
  framework: "FRAMEWORK",
  container: "CONTAINER",
  "operating-system": "OPERATING_SYSTEM",
  device: "DEVICE",
  firmware: "FIRMWARE",
  file: "FILE",
};

const LICENSE_ID = /^(?:LicenseRef-[A-Za-z0-9.-]+|[A-Za-z0-9][A-Za-z0-9.+-]*)$/;
const LICENSE_EXPRESSION = /^\(?[A-Za-z0-9.+-]+(?: (?:AND|OR|WITH) \(?[A-Za-z0-9.+-]+\)?)*\)?$/;

/** The SPDX licence expression for `licenses`, or null when one of them is not an id or an expression. */
export function spdxLicense(licenses: readonly string[]): string | null {
  if (licenses.length === 0) return null;
  if (!licenses.every((license) => LICENSE_ID.test(license) || LICENSE_EXPRESSION.test(license))) return null;
  if (licenses.length === 1) return licenses[0]!;
  return licenses.map((license) => (LICENSE_ID.test(license) ? license : `(${license})`)).join(" AND ");
}

/** SPDX's time format: whole seconds, UTC. */
const spdxTime = (iso: string) => `${iso.slice(0, 19)}Z`;

function spdxPackage(component: SbomComponent): Record<string, unknown> {
  const license = spdxLicense(component.licenses);
  const checksums = component.hashes.flatMap((hash) => {
    const algorithm = CHECKSUMS[hash.alg.toUpperCase()];
    return algorithm ? [{ algorithm, checksumValue: hash.content }] : [];
  });
  return {
    SPDXID: `SPDXRef-Package-${component.position}`,
    name: component.name || component.package || "unnamed",
    ...(component.version ? { versionInfo: component.version } : {}),
    downloadLocation: "NOASSERTION",
    filesAnalyzed: false,
    licenseConcluded: "NOASSERTION",
    licenseDeclared: license ?? "NOASSERTION",
    ...(license === null && component.licenses.length > 0 ? { licenseComments: `Declared: ${component.licenses.join("; ")}` } : {}),
    copyrightText: "NOASSERTION",
    ...(PURPOSES[component.type] ? { primaryPackagePurpose: PURPOSES[component.type] } : { primaryPackagePurpose: "OTHER" }),
    ...(checksums.length > 0 ? { checksums } : {}),
    ...(component.purl ? { externalRefs: [{ referenceCategory: "PACKAGE-MANAGER", referenceType: "purl", referenceLocator: component.purl }] } : {}),
    ...(component.locations.length > 0 ? { sourceInfo: `Found in ${component.locations.join(", ")}` } : {}),
    ...(component.project ? { comment: "The repository's own package: gitlib does not match it against advisories." } : {}),
  };
}

/** SBOM `sha256` as an SPDX 2.3 JSON document about `subject`, scrubbed. */
export function spdxExport(db: Parameters<typeof getSbom>[0], sha256: string, subject: SbomSubject, scrub: ExportScrubber): ExportFile {
  const record = stored(db, sha256);
  const components = getSbomComponents(db, sha256);
  const subjectId = "SPDXRef-Subject";
  const version = subjectVersion(subject);
  const document = {
    spdxVersion: "SPDX-2.3",
    dataLicense: "CC0-1.0",
    SPDXID: "SPDXRef-DOCUMENT",
    name: `${subjectName(subject)}@${version}`,
    documentNamespace: `https://gitlib.invalid/spdx/${sha256}/${encodeURIComponent(version)}`,
    creationInfo: {
      created: spdxTime(record.recordedAt),
      creators: ["Tool: gitlib", `Tool: ${record.generator.name}-${record.generator.version}`],
      comment: `Made from the SBOM gitlib stored as sha256:${sha256} (${record.generator.name} ${record.generator.version}, CycloneDX). Operating-system and file components are left out.`,
    },
    packages: [
      {
        SPDXID: subjectId,
        name: subjectName(subject),
        versionInfo: version,
        downloadLocation: "NOASSERTION",
        filesAnalyzed: false,
        licenseConcluded: "NOASSERTION",
        licenseDeclared: "NOASSERTION",
        copyrightText: "NOASSERTION",
        primaryPackagePurpose: subject.kind === "commit" ? "SOURCE" : "CONTAINER",
      },
      ...components.map(spdxPackage),
    ],
    relationships: [
      { spdxElementId: "SPDXRef-DOCUMENT", relationshipType: "DESCRIBES", relatedSpdxElement: subjectId },
      ...components.map((component) => ({ spdxElementId: subjectId, relationshipType: "CONTAINS", relatedSpdxElement: `SPDXRef-Package-${component.position}` })),
    ],
  };
  const before = scrub.withheld;
  const text = `${JSON.stringify(scrub.deep(document), null, 2)}\n`;
  return {
    fileName: `${fileSafe(subjectName(subject))}-${fileSafe(version.replace(/^sha256:/, "")).slice(0, 12)}.spdx.json`,
    mediaType: "application/spdx+json",
    text,
    withheld: scrub.withheld - before,
  };
}

/** SBOM `sha256` in `format`, about `subject`. */
export function sbomExport(db: Parameters<typeof getSbom>[0], sha256: string, format: SbomFormat, subject: SbomSubject, scrub: ExportScrubber): ExportFile {
  return format === "cyclonedx" ? cycloneDxExport(db, sha256, subject, scrub) : spdxExport(db, sha256, subject, scrub);
}
