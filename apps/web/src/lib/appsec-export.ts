// Links to the appsec export downloads (`/api/appsec/export`, routes/api.appsec.export.ts). Safe for the browser: it
// only builds addresses.

export interface ExportLink {
  what: "sbom" | "findings" | "vex";
  format?: string;
  /** A watched repository's path; absent for every watched repository (findings, OpenVEX). */
  repo?: string | null;
  /** SBOM: a tag, "tip", or a commit id. */
  ref?: string | null;
  /** SBOM: a base image's digest at that commit. */
  image?: string | null;
  asOf?: string | null;
}

/** The address of a download. */
export function exportHref(link: ExportLink): string {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(link)) if (typeof value === "string" && value !== "") query.set(name, value);
  return `/api/appsec/export?${query.toString()}`;
}
