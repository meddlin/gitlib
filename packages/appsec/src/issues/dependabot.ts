// The Dependabot link (E6 step 3): a dependency issue shows an open Dependabot pull request for its package as a fix in
// progress.
//
// Dependabot watch stays where it is (core, gitlib.db) and works with appsec off; this only reads its newest check. A
// pull request is a fix for an issue when it is in a GitHub repository that a watched copy of the issue's lineage tracks
// (its forge copies, which the web app's identity sync records) and its commit message names the issue's package as a
// dependency, in the same ecosystem when the branch says which. Dependabot does not say reliably which manifest a pull
// request changes, so a pull request for the package counts for every manifest of the repository.

import type { Bucket, GitLibApp, StoredFinding } from "@gitlib/core";
import { baseEcosystem } from "../dependencies/purl.js";

/** An open Dependabot pull request that updates an issue's package. */
export interface DependabotFix {
  /** `owner/repo`. */
  repo: string;
  number: number;
  title: string;
  url: string;
  /** Dependabot watch's verdict: ready, review-first, needs-work or waiting. */
  bucket: Bucket;
  /** When GitHub was last asked about it. */
  observedAt: string;
}

/** Dependabot's ecosystem (the second part of a `dependabot/<ecosystem>/…` branch) → OSV's. */
const ECOSYSTEMS: Record<string, string> = {
  npm_and_yarn: "npm",
  bun: "npm",
  pip: "PyPI",
  pipenv: "PyPI",
  poetry: "PyPI",
  uv: "PyPI",
  maven: "Maven",
  gradle: "Maven",
  go_modules: "Go",
  cargo: "crates.io",
  bundler: "RubyGems",
  composer: "Packagist",
  nuget: "NuGet",
  github_actions: "GitHub Actions",
  pub: "Pub",
  hex: "Hex",
  mix: "Hex",
  swift: "SwiftURL",
};

/** A package name as compared: case-insensitive, and PyPI's the way PEP 503 normalises it. */
function nameKey(ecosystem: string | null, name: string): string {
  const lower = name.trim().toLowerCase();
  return ecosystem !== null && baseEcosystem(ecosystem) === "PyPI" ? lower.replace(/[-_.]+/g, "-") : lower;
}

/** Finds the open Dependabot pull requests that update a package, from Dependabot watch's newest check. */
export type DependabotFixFinder = (slugs: readonly string[], ecosystem: string | null, name: string) => DependabotFix[];

/** A finder over the newest Dependabot check `app` holds (none before the first check). */
export function dependabotFixFinder(app: Pick<GitLibApp, "dependabotStore">): DependabotFixFinder {
  let items: StoredFinding[] = [];
  try {
    items = app.dependabotStore.latestRun()?.report.items ?? [];
  } catch {
    items = [];
  }
  const byRepo = new Map<string, StoredFinding[]>();
  for (const item of items) {
    const key = item.pr.repo.toLowerCase();
    byRepo.set(key, [...(byRepo.get(key) ?? []), item]);
  }
  return (slugs, ecosystem, name) => {
    const fixes: DependabotFix[] = [];
    const base = ecosystem === null ? null : baseEcosystem(ecosystem);
    for (const slug of new Set(slugs.map((value) => value.toLowerCase()))) {
      for (const item of byRepo.get(slug) ?? []) {
        const prEcosystem = item.pr.ecosystem === null ? null : (ECOSYSTEMS[item.pr.ecosystem] ?? null);
        if (base !== null && prEcosystem !== null && prEcosystem !== base) continue;
        const wanted = nameKey(base, name);
        if (!item.pr.dependencies.some((dependency) => nameKey(base, dependency) === wanted)) continue;
        fixes.push({ repo: item.pr.repo, number: item.pr.number, title: item.pr.title, url: item.pr.url, bucket: item.bucket, observedAt: item.observedAt });
      }
    }
    return fixes.sort((a, b) => a.repo.localeCompare(b.repo) || a.number - b.number);
  };
}
