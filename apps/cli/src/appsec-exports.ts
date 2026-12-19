// The CLI's SBOM view, SBOM difference and exports (E7 step 5): `gitlib appsec sbom`, `sbom-diff` and `export`.

import fs from "node:fs";
import path from "node:path";
import { GitLibError } from "@gitlib/core";
import {
  commitSbom,
  exportScrubber,
  findingsExport,
  isFindingsFormat,
  isoTime,
  isSbomFormat,
  openVexExport,
  resolveWatchedCopy,
  sbomDiff,
  sbomExport,
  sbomPackages,
  type CommitSbom,
  type ExportFile,
  type IdentityContext,
  type SbomComponent,
  type SbomDiff,
  type SbomPackages,
} from "@gitlib/appsec";

const short = (commit: string) => commit.slice(0, 12);
const digest = (sha256: string) => `sha256:${sha256.slice(0, 12)}`;
const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

function componentToDict(component: SbomComponent): Record<string, unknown> {
  return {
    name: component.name,
    version: component.version,
    type: component.type,
    purl: component.purl,
    ecosystem: component.ecosystem,
    licenses: component.licenses,
    locations: component.locations,
    project: component.project,
  };
}

/** The `--json` form of `gitlib appsec sbom`. */
export function commitSbomToDict(view: CommitSbom, packages: SbomPackages | null): Record<string, unknown> {
  return {
    repository: view.path,
    commit: view.commit,
    refs: view.refs.map((ref) => ref.name),
    sbom: view.sbom
      ? {
          sha256: view.sbom.sha256,
          generator: view.sbom.generator,
          stored_at: view.sbom.recordedAt,
          scanned_at: view.observation?.recordedAt ?? null,
          components: view.sbom.componentCount,
          unmatchable: view.sbom.unmatchableCount,
          projects: view.sbom.projectCount,
        }
      : null,
    packages: packages ? packages.packages.map(componentToDict) : [],
    unmatchable: packages ? packages.unmatchable.map(componentToDict) : [],
    projects: packages ? packages.projects.map(componentToDict) : [],
    images: view.images.map((image) => ({
      file: image.file,
      line: image.line,
      image: image.image,
      reference: image.reference,
      digest: image.digest,
      platform: image.platform,
      sbom: image.sbom ? { sha256: image.sbom.sha256, components: image.sbom.componentCount } : null,
    })),
  };
}

function packageLine(component: SbomComponent): string {
  const where = component.locations.length > 0 ? `  ${component.locations.join(", ")}` : "";
  const licences = component.licenses.length > 0 ? `  ${component.licenses.join(", ")}` : "";
  return `  ${component.name} ${component.version ?? ""}`.trimEnd() + `  ${component.purl ?? component.rawPurl ?? "(no purl)"}${licences}${where}`;
}

/** `gitlib appsec sbom` as text: the SBOM, its packages, and the base images. */
export function renderCommitSbom(view: CommitSbom, packages: SbomPackages | null, imageAsked: string | null): string {
  const refs = view.refs.length > 0 ? `${view.refs.map((ref) => ref.name).join(", ")} @ ` : "";
  const lines = [`${view.path} ${refs}${short(view.commit)}`];
  if (imageAsked === null) {
    if (!view.sbom) lines.push("No SBOM: this commit has not been scanned, or its scan failed. `gitlib appsec scan` scans the tip and tags.");
    else {
      const own = view.sbom.projectCount > 0 ? `, ${view.sbom.projectCount} of the repository's own` : "";
      lines.push(
        `SBOM ${digest(view.sbom.sha256)}: ${plural(view.sbom.componentCount - view.sbom.unmatchableCount - view.sbom.projectCount, "package")}${view.sbom.unmatchableCount > 0 ? `, ${view.sbom.unmatchableCount} that can't be matched` : ""}${own}; ${view.sbom.generator.name} ${view.sbom.generator.version}, scanned ${view.observation?.recordedAt ?? view.sbom.recordedAt}`,
      );
    }
  }
  if (packages) {
    const image = imageAsked ? view.images.find((entry) => entry.digest === imageAsked || entry.image === imageAsked) : null;
    if (image) lines.push(`Base image ${image.image}:${image.reference} in ${image.file}:${image.line}, ${image.digest} (${image.platform}), SBOM ${digest(packages.sha256)}`);
    lines.push("", `Packages (${packages.packages.length})`, ...packages.packages.map(packageLine));
    if (packages.unmatchable.length > 0) lines.push("", `Can't be matched: no package URL (${packages.unmatchable.length})`, ...packages.unmatchable.map(packageLine));
    if (packages.projects.length > 0) lines.push("", `The repository's own, not matched (${packages.projects.length})`, ...packages.projects.map(packageLine));
  }
  if (imageAsked === null && view.images.length > 0) {
    lines.push("", `Base images (${view.images.length})`);
    for (const image of view.images) {
      lines.push(
        `  ${image.image}:${image.reference} in ${image.file}:${image.line}: ${image.digest ? `${image.digest}` : "not resolved"}${image.sbom ? `, SBOM ${digest(image.sbom.sha256)} (${plural(image.sbom.componentCount, "component")}); \`--image ${image.digest}\` lists them` : ", no SBOM"}`,
      );
    }
  }
  return lines.join("\n");
}

/** The SBOM view of `spec` (default: the tip) in the watched repository `repo`; with `image`, one of its base images'. */
export function readCommitSbom(ctx: IdentityContext, repo: string, spec: string, image: string | null): { view: CommitSbom; packages: SbomPackages | null } {
  const view = commitSbom(ctx, resolveWatchedCopy(ctx, repo), spec);
  if (image !== null) {
    const found = view.images.find((entry) => entry.digest === image || entry.image === image);
    if (!found) throw new GitLibError(`${short(view.commit)} names no base image ${image}. \`gitlib appsec sbom ${repo} ${spec}\` lists them.`);
    if (!found.sbom) throw new GitLibError(`gitlib has no SBOM of ${found.image}:${found.reference} yet.`);
    return { view, packages: sbomPackages(ctx, found.sbom.sha256) };
  }
  return { view, packages: view.sbom ? sbomPackages(ctx, view.sbom.sha256) : null };
}

/** `gitlib appsec sbom-diff` as text. */
export function renderSbomDiff(diff: SbomDiff): string {
  const side = (entry: SbomDiff["from"]) => `${entry.refs.length > 0 ? entry.refs.map((ref) => ref.name).join(", ") : entry.spec} (${short(entry.commit)})`;
  const lines = [`${diff.path}: ${side(diff.from)} → ${side(diff.to)}, as gitlib knows them at ${diff.readAt}`];
  const { packages, images, issues } = diff;
  if (!diff.comparable) {
    lines.push(`Packages not compared: ${!diff.from.sbom ? side(diff.from) : side(diff.to)} has no SBOM yet.`);
  } else {
    lines.push("", `Packages: ${packages.added.length} added, ${packages.removed.length} removed, ${packages.changed.length} changed, ${packages.unchanged} unchanged`);
    for (const pkg of packages.added) lines.push(`  + ${pkg.name} ${pkg.versions.join(", ")}  ${pkg.manifest}`);
    for (const pkg of packages.removed) lines.push(`  - ${pkg.name} ${pkg.versions.join(", ")}  ${pkg.manifest}`);
    for (const pkg of packages.changed) lines.push(`  ~ ${pkg.name} ${pkg.from.join(", ")} → ${pkg.to.join(", ")}  ${pkg.manifest}`);
  }
  if (images.added.length + images.removed.length + images.changed.length > 0) {
    lines.push("", "Base images");
    for (const image of images.added) lines.push(`  + ${image.image}:${image.reference}  ${image.file}`);
    for (const image of images.removed) lines.push(`  - ${image.image}:${image.reference}  ${image.file}`);
    for (const image of images.changed) lines.push(`  ~ ${image.image} ${image.from.reference} → ${image.to.reference}  ${image.file}`);
  }
  lines.push("", `Issues: ${issues.fixed.length} fixed, ${issues.introduced.length} introduced, ${issues.unchanged} at both (compared: ${issues.compared.join(", ") || "nothing"})`);
  const issueLine = (mark: string, issue: SbomDiff["issues"]["fixed"][number]) =>
    `  ${mark} ${issue.handle}  ${issue.kind}  ${issue.severity}  ${issue.title}  ${issue.where}${issue.line !== null ? `:${issue.line}` : ""}`;
  for (const issue of issues.fixed) lines.push(issueLine("fixed     ", issue));
  for (const issue of issues.introduced) lines.push(issueLine("introduced", issue));
  lines.push("", "Secrets are found in history, not in one commit: `gitlib appsec issues list <repo> --kind secret` lists them.");
  return lines.join("\n");
}

export function readSbomDiff(ctx: IdentityContext, repo: string, from: string, to: string): SbomDiff {
  return sbomDiff(ctx, resolveWatchedCopy(ctx, repo), from, to);
}

export interface ExportRequest {
  what: string;
  repo?: string;
  ref?: string;
  format?: string;
  image?: string;
  asOf?: string;
}

/** The file `gitlib appsec export` makes. Every export goes through the scrubber, which withholds any string holding a secret. */
export function makeExport(ctx: IdentityContext, appHome: string, request: ExportRequest): ExportFile {
  const scrub = exportScrubber(ctx.db, appHome);
  switch (request.what) {
    case "sbom": {
      const format = request.format ?? "cyclonedx";
      if (!isSbomFormat(format)) throw new GitLibError("An SBOM exports as cyclonedx or spdx.");
      if (!request.repo) throw new GitLibError("Say which repository's SBOM to export.");
      const { view } = readCommitSbom(ctx, request.repo, request.ref ?? "tip", null);
      if (request.image) {
        const image = view.images.find((entry) => entry.digest === request.image || entry.image === request.image);
        if (!image?.sbom || !image.digest) throw new GitLibError(`gitlib has no SBOM of base image ${request.image} at ${short(view.commit)}.`);
        return sbomExport(ctx.db, image.sbom.sha256, format, { kind: "image", image: image.image, digest: image.digest }, scrub);
      }
      if (!view.sbom) throw new GitLibError(`${short(view.commit)} has no SBOM yet: scan it first (\`gitlib appsec scan\`).`);
      return sbomExport(ctx.db, view.sbom.sha256, format, { kind: "commit", repository: view.path, commit: view.commit }, scrub);
    }
    case "findings": {
      const format = request.format ?? "sarif";
      if (!isFindingsFormat(format)) throw new GitLibError("Findings export as sarif, json or csv.");
      return findingsExport(ctx, { copy: request.repo ? resolveWatchedCopy(ctx, request.repo) : null }, format, scrub);
    }
    case "vex": {
      if (request.format && request.format !== "openvex") throw new GitLibError("Triage exports as openvex.");
      return openVexExport(ctx, { copy: request.repo ? resolveWatchedCopy(ctx, request.repo) : null }, scrub, request.asOf ? { asOf: isoTime(request.asOf) } : {});
    }
    default:
      throw new GitLibError(`Export sbom, findings or vex, not ${JSON.stringify(request.what)}.`);
  }
}

/** Writes `file` to `output` (a file, or a folder to put it in under its own name), returning where it went. */
export function writeExport(file: ExportFile, output: string): string {
  const target = fs.existsSync(output) && fs.statSync(output).isDirectory() ? path.join(output, file.fileName) : output;
  fs.writeFileSync(target, file.text);
  return target;
}
