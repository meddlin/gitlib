// The rules in the runner's image (Dockerfile.scan-runner, stage `rules`): GitLab's SAST rules for code scanning, and
// gitlib's own Compose rules for infrastructure scanning, with an index that `rules/select-rules.mjs` wrote when the
// image was built. The index says, for each rule id, which file it is in, its licence, and the stable ids that stay
// the same when a rule is renamed.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isRecord, type RulesInfo } from "./contract.js";

export type RuleKind = "code" | "compose";

export interface RuleEntry {
  id: string;
  kind: RuleKind;
  /** The rule's file, relative to the rules folder. */
  file: string;
  licence: string;
  /** Other ids the same rule has had or goes by (GitLab's `primary_id`s, `metadata.gitlib-aliases`). */
  aliases: string[];
}

export interface RuleSource {
  name: string;
  version: string;
  commit: string | null;
}

export class RuleIndex {
  private readonly byId = new Map<string, RuleEntry>();

  constructor(
    /** The rules folder: index.json and one folder per kind. */
    readonly dir: string,
    readonly sources: Partial<Record<RuleKind, RuleSource>>,
    entries: readonly RuleEntry[],
  ) {
    for (const entry of entries) this.byId.set(entry.id, entry);
  }

  /** The folder Opengrep is given as `--config` for one kind of rule. */
  folder(kind: RuleKind): string {
    return join(this.dir, kind);
  }

  count(kind: RuleKind): number {
    let n = 0;
    for (const entry of this.byId.values()) if (entry.kind === kind) n++;
    return n;
  }

  /** What `GET /health` and each result say about the rules of one kind; null when the image has none. */
  info(kind: RuleKind): RulesInfo | null {
    const source = this.sources[kind];
    const count = this.count(kind);
    if (!source || count === 0) return null;
    return { name: source.name, version: source.version, commit: source.commit, count };
  }

  /**
   * The rule an Opengrep result is from. Opengrep names a rule from a config folder by the rule file's path, dotted,
   * then the rule's id (`opt.scan-rules.code.javascript.eval.javascript_eval_rule-eval-with-expression`); the id is
   * what stays put. Null for a rule the index does not know.
   */
  ruleOf(checkId: string): RuleEntry | null {
    const direct = this.byId.get(checkId);
    if (direct) return direct;
    // Rule ids may contain dots, so try every suffix after a dot, longest first.
    for (let dot = checkId.indexOf("."); dot !== -1; dot = checkId.indexOf(".", dot + 1)) {
      const entry = this.byId.get(checkId.slice(dot + 1));
      if (entry) return entry;
    }
    return null;
  }
}

/** Reads `<dir>/index.json`. A missing or unreadable index gives an empty one: scans then fail with a clear message. */
export async function loadRuleIndex(dir: string): Promise<{ index: RuleIndex; error: string | null }> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(join(dir, "index.json"), "utf8"));
  } catch (error) {
    return { index: new RuleIndex(dir, {}, []), error: `The rules index ${join(dir, "index.json")} could not be read: ${(error as Error).message}` };
  }
  if (!isRecord(raw) || !isRecord(raw.rules)) return { index: new RuleIndex(dir, {}, []), error: `${join(dir, "index.json")} is not a rules index` };
  const sources: Partial<Record<RuleKind, RuleSource>> = {};
  if (isRecord(raw.sources)) {
    for (const kind of ["code", "compose"] as const) {
      const source = raw.sources[kind];
      if (isRecord(source) && typeof source.name === "string" && typeof source.version === "string") {
        sources[kind] = { name: source.name, version: source.version, commit: typeof source.commit === "string" ? source.commit : null };
      }
    }
  }
  const entries: RuleEntry[] = [];
  for (const [id, value] of Object.entries(raw.rules)) {
    if (!isRecord(value) || (value.kind !== "code" && value.kind !== "compose") || typeof value.file !== "string") continue;
    entries.push({
      id,
      kind: value.kind,
      file: value.file,
      licence: typeof value.licence === "string" ? value.licence : "",
      aliases: Array.isArray(value.aliases) ? value.aliases.filter((alias): alias is string => typeof alias === "string") : [],
    });
  }
  return { index: new RuleIndex(dir, sources, entries), error: null };
}
