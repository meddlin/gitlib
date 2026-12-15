// The HTTP contract lives in @gitlib/appsec (packages/appsec/src/scan-runner/contract.ts), so this runner and the web
// side's client are built against one definition. The build bundles it in; the image needs nothing else from appsec.
export * from "@gitlib/appsec/scan-runner-contract";
