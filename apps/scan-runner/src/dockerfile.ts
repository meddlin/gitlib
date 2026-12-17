// The base images a Dockerfile names (E10 step 2): each `FROM`, with build arguments that have defaults filled in, and
// the image reference normalised the way Docker resolves it (`node` is docker.io/library/node). `scratch` and earlier
// stages (`FROM build`) are not images; a `FROM` that needs a build argument with no default can't be resolved and is
// reported as such.

import type { BaseImage, UnresolvedImage } from "./contract.js";

/**
 * Dockerfiles as Docker, Podman and Trivy find them: Dockerfile, Containerfile, Dockerfile.prod, web.Dockerfile. Not a
 * document about one (Dockerfile.md, dockerfile.txt).
 */
export const DOCKERFILE = /(?:^|\/)(?:(?:Dockerfile|Containerfile)(?:\.(?!(?:md|markdown|txt|rst|adoc|html?)$)[^/]+)?|[^/]+\.(?:dockerfile|containerfile))$/i;

interface Instruction {
  keyword: string;
  args: string;
  line: number;
}

/** The instructions of a Dockerfile: comments dropped, continued lines (ending in `\`) joined, each with its first line. */
function instructions(text: string): Instruction[] {
  const out: Instruction[] = [];
  let pending: { text: string; line: number } | null = null;
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = index + 1;
    const trimmed = raw.trim();
    if (trimmed.startsWith("#")) return;
    if (pending === null && trimmed === "") return;
    const continued = /\\\s*$/.test(raw);
    const part = continued ? raw.replace(/\\\s*$/, "") : raw;
    pending = pending ? { text: `${pending.text} ${part.trim()}`, line: pending.line } : { text: part.trim(), line };
    if (!continued) {
      const match = /^(\S+)\s*(.*)$/s.exec(pending.text);
      if (match) out.push({ keyword: match[1]!.toUpperCase(), args: match[2]!.trim(), line: pending.line });
      pending = null;
    }
  });
  if (pending) {
    const last = pending as { text: string; line: number };
    const match = /^(\S+)\s*(.*)$/s.exec(last.text);
    if (match) out.push({ keyword: match[1]!.toUpperCase(), args: match[2]!.trim(), line: last.line });
  }
  return out;
}

const unquote = (value: string): string => value.replace(/^(["'])(.*)\1$/s, "$2");

/** `ARG A=1 B="two" C` → [["A", "1"], ["B", "two"], ["C", null]]. */
function argDefaults(args: string): [string, string | null][] {
  const out: [string, string | null][] = [];
  for (const match of args.matchAll(/([A-Za-z_][A-Za-z0-9_]*)(?:=("[^"]*"|'[^']*'|\S*))?/g)) out.push([match[1]!, match[2] === undefined ? null : unquote(match[2])]);
  return out;
}

/** `value` with `$NAME`, `${NAME}` and `${NAME:-default}` filled in from `vars`; null when one has no value. */
export function substitute(value: string, vars: ReadonlyMap<string, string | null>): string | null {
  let missing = false;
  const out = value.replace(/\$(?:\{([A-Za-z_][A-Za-z0-9_]*)(?::?([-+])([^}]*))?\}|([A-Za-z_][A-Za-z0-9_]*))/g, (_all, braced, op, word, bare) => {
    const name = (braced ?? bare) as string;
    const set = vars.get(name) ?? null;
    if (op === "-") return set ?? word;
    if (op === "+") return set !== null ? word : "";
    if (set === null) missing = true;
    return set ?? "";
  });
  return missing ? null : out;
}

export interface ImageReference {
  /** The repository with its registry: "docker.io/library/node". */
  image: string;
  tag: string | null;
  digest: string | null;
}

const NAME = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{1,5})?(\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)+$/;

/**
 * An image reference as Docker reads it: the registry is the first part when it has a dot or a port or is
 * `localhost`, else docker.io, where a one-part name is under `library/`. Null when it is not a valid reference.
 */
export function imageReference(reference: string): ImageReference | null {
  const [nameAndTag, digest, ...extra] = reference.split("@");
  if (!nameAndTag || extra.length > 0 || (digest !== undefined && !/^sha256:[0-9a-f]{64}$/.test(digest))) return null;
  const slash = nameAndTag.lastIndexOf("/");
  const colon = nameAndTag.lastIndexOf(":");
  const tag = colon > slash ? nameAndTag.slice(colon + 1) : null;
  const name = colon > slash ? nameAndTag.slice(0, colon) : nameAndTag;
  if (tag !== null && !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(tag)) return null;
  const parts = name.split("/");
  const first = parts[0]!;
  let image: string;
  if (parts.length > 1 && (first.includes(".") || first.includes(":") || first === "localhost")) {
    image = (first === "index.docker.io" || first === "registry-1.docker.io" ? ["docker.io", ...parts.slice(1)] : parts).join("/");
  } else {
    image = parts.length === 1 ? `docker.io/library/${name}` : `docker.io/${name}`;
  }
  if (!NAME.test(image)) return null;
  return { image, tag: tag ?? (digest === undefined ? "latest" : null), digest: digest ?? null };
}

/** The base images `text` (the Dockerfile at `file`) names, and the `FROM`s that could not be resolved. */
export function parseDockerfile(text: string, file: string): { images: BaseImage[]; unresolved: UnresolvedImage[] } {
  const all = instructions(text);
  const global = new Map<string, string | null>();
  const stages: string[] = [];
  const images: BaseImage[] = [];
  const unresolved: UnresolvedImage[] = [];
  let seenFrom = false;
  let stage = -1;
  for (const instruction of all) {
    if (instruction.keyword === "ARG" && !seenFrom) {
      for (const [name, value] of argDefaults(instruction.args)) global.set(name, value);
      continue;
    }
    if (instruction.keyword !== "FROM") continue;
    seenFrom = true;
    stage++;
    const words = instruction.args.split(/\s+/).filter(Boolean);
    let platform: string | null = null;
    while (words[0]?.startsWith("--")) {
      const flag = words.shift()!;
      const value = /^--platform=(.+)$/i.exec(flag)?.[1];
      if (value) platform = substitute(value, global);
    }
    const written = words[0];
    const alias = words[1]?.toUpperCase() === "AS" && words[2] ? words[2].toLowerCase() : null;
    if (!written) {
      unresolved.push({ file, line: instruction.line, reason: "FROM names no image" });
      stages.push(alias ?? "");
      continue;
    }
    const resolved = substitute(written, global);
    stages.push(alias ?? "");
    if (resolved === null) {
      unresolved.push({ file, line: instruction.line, reason: `${written} needs a build argument that has no default` });
      continue;
    }
    if (resolved.toLowerCase() === "scratch" || stages.slice(0, -1).includes(resolved.toLowerCase())) continue;
    const reference = imageReference(resolved);
    if (!reference) {
      unresolved.push({ file, line: instruction.line, reason: `${resolved} is not an image reference` });
      continue;
    }
    images.push({
      file,
      line: instruction.line,
      stage,
      alias,
      ...reference,
      platform: platform && /^[a-z0-9]+\/[a-z0-9_]+(\/[a-z0-9]+)?$/.test(platform) ? platform : null,
      final: false,
    });
  }
  const last = images.at(-1);
  if (last && last.stage === stage) last.final = true;
  return { images, unresolved };
}
