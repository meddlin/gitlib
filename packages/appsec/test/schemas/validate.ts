// Validates exports against the official JSON schemas vendored in this folder (README.md says where each came from).
//
// - CycloneDX 1.6 and SPDX 2.3 are draft-07 schemas: Ajv's default dialect.
// - OpenVEX 0.2.0 is a draft 2020-12 schema: Ajv's 2020 build.
// - SARIF 2.1.0 is a draft-04 schema. Ajv 8 has no draft-04 dialect; the SARIF schema uses no keyword whose meaning
//   changed after draft-04 (no boolean exclusiveMinimum/Maximum), so it is read as draft-07 with its `id` as `$id`. The
//   vendored file itself is unchanged.

import fs from "node:fs";
import path from "node:path";
import Ajv, { type ValidateFunction } from "ajv";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

const here = import.meta.dirname;
const load = (file: string): Record<string, unknown> => JSON.parse(fs.readFileSync(path.join(here, file), "utf8")) as Record<string, unknown>;

/** The formats the vendored schemas use that Ajv's format plugin lacks: CycloneDX's `idn-email` and `iri-reference`, OpenVEX's `iri`. */
function formats(ajv: Ajv | Ajv2020): void {
  (addFormats as unknown as (ajv: Ajv | Ajv2020) => void)(ajv);
  ajv.addFormat("idn-email", true);
  ajv.addFormat("idn-hostname", true);
  ajv.addFormat("iri", /^[a-zA-Z][a-zA-Z0-9+.-]*:[^\s]*$/);
  ajv.addFormat("iri-reference", /^[^\s]*$/);
}

let cache: Record<"cyclonedx" | "spdx" | "sarif" | "openvex", ValidateFunction> | null = null;

function validators() {
  if (cache) return cache;
  const draft7 = new Ajv({ strict: false, allErrors: true });
  formats(draft7);
  draft7.addSchema(load("cyclonedx-spdx.schema.json"), "spdx.schema.json");
  draft7.addSchema(load("cyclonedx-jsf-0.82.schema.json"), "jsf-0.82.schema.json");
  const cyclonedx = draft7.compile(load("cyclonedx-bom-1.6.schema.json"));
  const spdx = draft7.compile(load("spdx-2.3.schema.json"));
  const sarifSchema = load("sarif-2.1.0.schema.json");
  const { $schema: _draft4, id, ...sarifRest } = sarifSchema;
  const sarif = draft7.compile({ ...sarifRest, $id: String(id) });
  const draft2020 = new Ajv2020({ strict: false, allErrors: true });
  formats(draft2020);
  const openvex = draft2020.compile(load("openvex-0.2.0.schema.json"));
  cache = { cyclonedx, spdx, sarif, openvex };
  return cache;
}

/** The schema's errors for `document` in `format`, as text; empty when it is valid. */
export function schemaErrors(format: "cyclonedx" | "spdx" | "sarif" | "openvex", document: unknown): string[] {
  const validate = validators()[format];
  if (validate(document)) return [];
  return (validate.errors ?? []).map((error) => `${error.instancePath || "/"} ${error.message ?? ""} ${JSON.stringify(error.params)}`);
}
