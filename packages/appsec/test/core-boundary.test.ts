import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { APPSEC_PACKAGE_NAME } from "../src/index.js";

// @gitlib/appsec may depend on @gitlib/core, never the other way round: core must keep working, unchanged, with
// appsec switched off or removed. This fails if anything under packages/core/src imports appsec, by package name or
// by a relative path into packages/appsec, or if core's package.json lists it.

const packagesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const coreDir = path.join(packagesDir, "core");
const coreSrc = path.join(coreDir, "src");
const appsecDir = path.join(packagesDir, "appsec");

const SOURCE_FILE = /\.(?:[cm]?[jt]sx?)$/;

/** Every module specifier in `source`: static and type imports, re-exports, dynamic import() and require(). */
function specifiers(source: string): string[] {
  const found: string[] = [];
  const patterns = [
    /\b(?:import|export)\s+(?:type\s+)?[^'"`;]*?\bfrom\s*["']([^"']+)["']/g,
    /\bimport\s*["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const pattern of patterns) for (const match of source.matchAll(pattern)) found.push(match[1]!);
  return found;
}

function importsAppsec(specifier: string, fromFile: string): boolean {
  if (specifier === APPSEC_PACKAGE_NAME || specifier.startsWith(`${APPSEC_PACKAGE_NAME}/`)) return true;
  if (!specifier.startsWith(".")) return false;
  const target = path.resolve(path.dirname(fromFile), specifier);
  return target === appsecDir || target.startsWith(`${appsecDir}${path.sep}`);
}

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return SOURCE_FILE.test(entry.name) ? [full] : [];
  });
}

describe("core never depends on appsec", () => {
  it("recognises every way a file can import appsec", () => {
    const file = path.join(coreSrc, "planning", "example.ts");
    const imports = (source: string) => specifiers(source).some((specifier) => importsAppsec(specifier, file));
    expect(imports('import { x } from "@gitlib/appsec";')).toBe(true);
    expect(imports("import type { X } from '@gitlib/appsec/scan';")).toBe(true);
    expect(imports('import {\n  a,\n  b,\n} from "@gitlib/appsec";')).toBe(true);
    expect(imports('export * from "@gitlib/appsec";')).toBe(true);
    expect(imports('import "@gitlib/appsec";')).toBe(true);
    expect(imports('const m = await import("@gitlib/appsec");')).toBe(true);
    expect(imports('const m = require("@gitlib/appsec");')).toBe(true);
    expect(imports('import { x } from "../../../appsec/src/index.js";')).toBe(true);
    expect(imports('import { x } from "@gitlib/core";')).toBe(false);
    expect(imports('import { x } from "../store.js";')).toBe(false);
    expect(imports('import { x } from "@gitlib/appsecurity";')).toBe(false);
  });

  it("finds no import of @gitlib/appsec under packages/core/src", () => {
    const files = sourceFiles(coreSrc);
    // Guards against a wrong path making the check pass on nothing.
    expect(files.length).toBeGreaterThan(20);
    const offenders = files.flatMap((file) =>
      specifiers(fs.readFileSync(file, "utf-8"))
        .filter((specifier) => importsAppsec(specifier, file))
        .map((specifier) => `${path.relative(packagesDir, file)} imports ${specifier}`),
    );
    expect(offenders).toEqual([]);
  });

  it("does not list @gitlib/appsec in core's package.json", () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(coreDir, "package.json"), "utf-8")) as Record<string, unknown>;
    for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
      expect(Object.keys((manifest[field] as Record<string, string> | undefined) ?? {}), field).not.toContain(APPSEC_PACKAGE_NAME);
    }
  });
});
