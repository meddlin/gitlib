# Official schemas for the export tests

The appsec export tests (`../exports.test.ts`, and the web end-to-end no-values test) validate every export against
these schemas with Ajv (`validate.ts`). Each file is unchanged from its source, fetched on 2026-12-18 at a pinned
commit.

| File | Format | Source | SHA-256 |
|---|---|---|---|
| `cyclonedx-bom-1.6.schema.json` | CycloneDX 1.6 | `CycloneDX/specification`, tag `1.6.1` (commit `8a27bfd1be5be0dcb2c208a34d2f4fa0b6d75bd7`), `schema/bom-1.6.schema.json` | `efc54d749e32a6e16abd19394b80b4c67d846e12c782e04505130375f94ea541` |
| `cyclonedx-spdx.schema.json` | SPDX licence ids, referenced by CycloneDX | same commit, `schema/spdx.schema.json` | `c41917196639055e9f9670811bac23ef777732144f3ff5a2f39686f61580dbe6` |
| `cyclonedx-jsf-0.82.schema.json` | JSON Signature Format, referenced by CycloneDX | same commit, `schema/jsf-0.82.schema.json` | `8bae002c25e723db7ee1f26afde680ae1a2b1a8f6b4b4b0fd65dc3becb090aae` |
| `spdx-2.3.schema.json` | SPDX 2.3 (JSON) | `spdx/spdx-spec`, tag `v2.3` (commit `aadf3b0b8dbbabdb4d880b0fc714255fea436ff7`), `schemas/spdx-schema.json` | `239208b7ac287b3cf5d9a9af23f9d69863971102a5e1587a27a398b43490b89b` |
| `sarif-2.1.0.schema.json` | SARIF 2.1.0 | OASIS, `https://docs.oasis-open.org/sarif/sarif/v2.1.0/errata01/os/schemas/sarif-schema-2.1.0.json` | `c3b4bb2d6093897483348925aaa73af03b3e3f4bd4ca38cef26dcb4212a2682e` |
| `openvex-0.2.0.schema.json` | OpenVEX 0.2.0 | `openvex/spec`, commit `93139bd2c65390b504e47f82f11c50451289f93a`, `openvex_json_schema.json` (its `$id` is `openvex_json_schema_0.2.0.json`; the `v0.2.0` tag predates the schema file) | `9373597734ed1d3ea5161a8b46d3866c4a8cfe76fd632fdd16aef01fb34b3238` |

To update one, fetch it from the same place at a newer pinned commit, update the table, and run the tests.
