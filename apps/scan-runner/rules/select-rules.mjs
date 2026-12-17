// Picks the rules the scan runner's image carries, at image build time (Dockerfile.scan-runner, stage `rules`).
//
//   node select-rules.mjs <sast-rules checkout> <gitlib rules folder> <out folder> <sast-rules tag> <sast-rules commit>
//
// Code scanning uses GitLab's SAST rules (https://gitlab.com/gitlab-org/security-products/sast-rules), only the parts
// whose licence lets gitlib publish the image and offer it as a service:
//   - the language folders at the top (c, csharp, go, java, javascript, python, scala): MIT, except the rules ported
//     from gosec, whose files say Apache-2.0 (also kept), and those ported from flawfinder, which say GPL-2.0 (left
//     out: copyleft, and not what the owner chose);
//   - rules/lgpl: LGPL-3.0.
// Left out: rules/lgpl-cc (LGPL with the Commons Clause, which forbids selling a service built on the rules) and
// rules/gitlab (GitLab's Enterprise Edition licence). Each file's own "# License:" line decides, whatever folder it
// is in: a file is kept only when that line names a licence its folder allows.
//
// Rules about hard-coded secrets (CWE-798, CWE-259, CWE-321) are left out as well: Gitleaks finds secrets, and a code
// finding on a secret would put the code around it into a hash.
//
// Infrastructure scanning adds gitlib's own Compose rules (<gitlib rules folder>/compose), run with the same engine.
//
// It writes <out>/code/… and <out>/compose/… (the rule files, keeping their paths), the licence texts, and
// <out>/index.json: for each rule id, its file, licence, and the stable ids GitLab's mapping files give it
// (`primary_id`), which let gitlib tell a renamed rule from a new one. The rule files follow GitLab's layout (one rule
// per file, "- id:" at the top of the list), so plain line matching reads what is needed and no YAML parser is
// installed.

import { copyFileSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";

const [sastRules, gitlibRules, out, tag, commit] = process.argv.slice(2);
if (!sastRules || !gitlibRules || !out || !tag || !/^[0-9a-f]{40}$/.test(commit ?? "")) {
  console.error("usage: node select-rules.mjs <sast-rules> <gitlib rules> <out> <tag> <commit>");
  process.exit(2);
}

const MIT_FOLDERS = ["c", "csharp", "go", "java", "javascript", "python", "scala"];
const LGPL_FOLDER = "rules/lgpl";
/** What a file's "# License:" line says, as an SPDX id, when it is a licence gitlib takes rules under. */
function licenceOf(line) {
  if (/commons clause|enterprise edition/i.test(line)) return null;
  if (/\bMIT\b/.test(line)) return "MIT";
  if (/\bApache[ -]2\.0\b/i.test(line)) return "Apache-2.0";
  if (/Lesser General Public License v?3/i.test(line)) return "LGPL-3.0";
  return null;
}
/** The licences each kind of folder may hold. */
const ALLOWED = { mit: ["MIT", "Apache-2.0"], lgpl: ["LGPL-3.0", "MIT", "Apache-2.0"] };
const SECRET_CWES = new Set(["CWE-798", "CWE-259", "CWE-321"]);

/** Every file under `dir` whose name matches `pattern`, as paths relative to `root`. */
function filesUnder(root, dir, pattern) {
  const found = [];
  const walk = (path) => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const full = join(path, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && pattern.test(entry.name)) found.push(relative(root, full));
    }
  };
  if (statSync(join(root, dir), { throwIfNoEntry: false })?.isDirectory()) walk(join(root, dir));
  return found.sort();
}

/** The one rule id a rule file declares, or null when it declares none or several. */
function ruleIdOf(text) {
  const ids = [...text.matchAll(/^ {0,2}- +id: *"?([A-Za-z0-9_.:-]+)"? *$/gm)].map((match) => match[1]);
  return ids.length === 1 ? ids[0] : null;
}

const cwesOf = (text) => [...text.matchAll(/\bCWE-\d+\b/g)].map((match) => match[0]);
const licenceLine = (text) => /^# *License: *(.+)$/m.exec(text)?.[1]?.trim() ?? null;

// GitLab's mapping files: which stable ids (primary_id) point at which rule file.
const aliases = new Map();
for (const file of filesUnder(sastRules, "mappings", /\.ya?ml$/)) {
  let path = null;
  for (const line of readFileSync(join(sastRules, file), "utf8").split("\n")) {
    const pathMatch = /^\s*-?\s*path: *"?([^"\s]+)"?\s*$/.exec(line);
    if (pathMatch) {
      path = pathMatch[1].replace(/\.ya?ml$/, "");
      continue;
    }
    const primary = /^\s*primary_id: *"?([^"\s]+)"?\s*$/.exec(line);
    if (primary && path) {
      const list = aliases.get(path) ?? new Set();
      list.add(primary[1]);
      aliases.set(path, list);
    }
  }
}

const index = {
  sources: {
    code: {
      name: "gitlab-sast-rules",
      url: "https://gitlab.com/gitlab-org/security-products/sast-rules",
      version: tag,
      commit,
      folders: { [MIT_FOLDERS.join(", ")]: "MIT (rules ported from gosec: Apache-2.0)", [LGPL_FOLDER]: "LGPL-3.0" },
    },
    compose: { name: "gitlib-compose-rules", version: "1", commit: null, licence: "written for gitlib" },
  },
  rules: {},
};
const skipped = { secrets: [], licence: [], unreadable: [] };

function take(kind, root, file, folder) {
  const text = readFileSync(join(root, file), "utf8");
  const id = ruleIdOf(text);
  if (id === null) {
    skipped.unreadable.push(file);
    return;
  }
  let licence = "gitlib";
  if (kind === "code") {
    licence = licenceOf(licenceLine(text) ?? "");
    if (licence === null || !ALLOWED[folder].includes(licence)) {
      skipped.licence.push(file);
      return;
    }
    if (cwesOf(text).some((cwe) => SECRET_CWES.has(cwe)) || /hard-?code.*(password|secret|key|token|credential)/i.test(id)) {
      skipped.secrets.push(file);
      return;
    }
  }
  if (index.rules[id]) throw new Error(`rule id ${id} is declared by ${index.rules[id].file} and ${file}`);
  const dest = join(out, kind, file);
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(join(root, file), dest);
  // GitLab's mapping files name a code rule's stable ids; a Compose rule lists the ids it had in metadata.gitlib-aliases.
  const own = kind === "compose" ? [.../gitlib-aliases:[ \t]*\n((?:[ \t]+-[ \t]*\S+[ \t]*\n?)+)/.exec(text)?.[1]?.matchAll(/-\s*"?([^"\s]+)"?/g) ?? []].map((m) => m[1]) : [];
  const stable = [...new Set([...(aliases.get(file.replace(/\.ya?ml$/, "")) ?? []), ...own])].filter((alias) => alias !== id).sort();
  index.rules[id] = { kind, file: `${kind}/${file}`, licence, aliases: stable };
}

for (const folder of MIT_FOLDERS) for (const file of filesUnder(sastRules, folder, /^rule-.*\.ya?ml$/)) take("code", sastRules, file, "mit");
for (const file of filesUnder(sastRules, LGPL_FOLDER, /^rule-.*\.ya?ml$/)) take("code", sastRules, file, "lgpl");
for (const file of filesUnder(gitlibRules, "compose", /^[^.].*\.ya?ml$/)) take("compose", gitlibRules, file, null);

// The licence texts the kept rules need, next to them.
mkdirSync(join(out, "code"), { recursive: true });
copyFileSync(join(sastRules, "LICENSE"), join(out, "code", "LICENSE-MIT"));
copyFileSync(join(sastRules, LGPL_FOLDER, "LICENSE"), join(out, "code", "LICENSE-LGPL-3.0"));
if (Object.values(index.rules).some((rule) => rule.licence === "Apache-2.0")) {
  // The Apache licence text, from the build image's Debian base (gosec's own copy is not in sast-rules).
  copyFileSync("/usr/share/common-licenses/Apache-2.0", join(out, "code", "LICENSE-Apache-2.0"));
}
writeFileSync(join(out, "index.json"), JSON.stringify(index, null, 1));

const count = (kind) => Object.values(index.rules).filter((rule) => rule.kind === kind).length;
console.log(
  `Rules: ${count("code")} code rules from sast-rules ${tag}, ${count("compose")} Compose rules; left out ` +
    `${skipped.secrets.length} hard-coded-secret rules, ${skipped.licence.length} for their licence, ${skipped.unreadable.length} unreadable`,
);
if (count("code") === 0 || count("compose") === 0) {
  console.error("No rules selected: the layout of sast-rules or of gitlib's rules has changed");
  process.exit(1);
}
