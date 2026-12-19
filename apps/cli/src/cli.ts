import path from "node:path";
import {
  GitLibError,
  SearchUnavailableError,
  backupFileName,
  createApplication,
  createBackup,
  getAppHome,
  getBackupDir,
  loadConfig,
  pruneBackups,
  readPlanningSchemaVersion,
  restoreBackup,
  verifyBackup,
  type BackupManifest,
  type DependabotBackend,
  type Env,
  type GitLibApp,
  type SearchBackend,
  type SystemDeps,
} from "@gitlib/core";
import { Command, CommanderError, InvalidArgumentError } from "commander";
import type { ScanRunner } from "@gitlib/appsec";
import { APPSEC_COMMAND_WORDS, APPSEC_TURN_ON, isAppsecInvocation, runAppsecCommand, type AppsecInvocation } from "./appsec.js";
import { editNotes } from "./notes.js";
import {
  dependabotReportToDict,
  renderDependabotReport,
  renderDetail,
  renderJson,
  renderPlanningRepos,
  renderSearchResults,
  renderTable,
  repoToDict,
  searchResultToDict,
} from "./render.js";

export const VERSION = "0.1.0";

const TRIGGER_NAMES = { cli: "the CLI", web: "the web page", schedule: "the schedule" } as const;

export interface CliIo {
  /** Merged over `process.env`, so callers only need to pass overrides. */
  env?: Env;
  stdout?: { write(chunk: string): unknown };
  stderr?: { write(chunk: string): unknown };
  system?: SystemDeps;
  /** Replaces the Meilisearch backend; tests use this to avoid a real server. */
  searchBackend?: SearchBackend | null;
  /** Replaces the GitHub backend of `dependabot check`; tests use this to avoid the network. */
  dependabotBackend?: DependabotBackend | null;
  /** Replaces the scan runner of `appsec scan` and `appsec rematch`; tests use a fake. */
  scanRunner?: ScanRunner;
}

type Invocation =
  | { name: "list"; technology?: string; notesOnly?: boolean; worktrees?: boolean; json?: boolean }
  | { name: "show"; repo: string; json?: boolean }
  | {
      name: "search";
      query: string;
      technology?: string;
      notesOnly?: boolean;
      worktrees?: boolean;
      limit?: number;
      json?: boolean;
    }
  | { name: "reindex" }
  | { name: "scan" }
  | { name: "migrate" }
  | { name: "ai-status"; json?: boolean }
  | { name: "appsec-status"; json?: boolean }
  | { name: "tui" }
  | { name: "open-code"; repo: string }
  | { name: "open-remote"; repo: string }
  | { name: "notes-edit"; repo: string }
  | { name: "dependabot-check"; json?: boolean; save: boolean }
  | { name: "dependabot-show"; json?: boolean }
  | { name: "dependabot-dismiss"; pr: DependabotPrRef; until?: string }
  | { name: "dependabot-restore"; pr: DependabotPrRef }
  | { name: "planning-backup"; destination?: string }
  | { name: "planning-repos"; json?: boolean }
  | { name: "planning-rename"; repo: string; slug: string }
  | { name: "planning-relink"; repo: string; path: string }
  | { name: "planning-archive"; repo: string }
  | { name: "planning-restore"; repo: string }
  | { name: "backup-create"; directory?: string; keep?: number }
  | { name: "backup-verify"; archive: string }
  | { name: "backup-restore"; archive: string; yes?: boolean }
  | AppsecInvocation;

type BackupInvocation = Extract<Invocation, { name: `backup-${string}` }>;

const isBackupInvocation = (invocation: Invocation): invocation is BackupInvocation =>
  invocation.name.startsWith("backup-");

interface DependabotPrRef {
  repo: string;
  number: number;
}

/** `owner/repo#123`, the way the report prints a pull request. */
function parsePrRef(value: string): DependabotPrRef {
  const match = /^(?<repo>[^#\s]+\/[^#\s]+)#(?<number>\d+)$/.exec(value);
  if (!match?.groups) throw new InvalidArgumentError("expected owner/repo#number, e.g. meddlin/gitlib#41");
  return { repo: match.groups["repo"]!, number: Number(match.groups["number"]) };
}

function parsePositiveInt(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) throw new InvalidArgumentError("must be a positive whole number");
  return parsed;
}

function buildProgram(
  streams: { out: (text: string) => void; err: (text: string) => void },
  onInvoke: (invocation: Invocation) => void,
): Command {
  const program = new Command("gitlib")
    .version(VERSION)
    .exitOverride()
    .configureOutput({ writeOut: streams.out, writeErr: streams.err });

  program
    .command("list", { isDefault: true })
    .description("List repositories")
    .option("--tech <technology>", "only repositories tagged with this technology")
    .option("--notes-only", "only repositories that have notes")
    .option("--worktrees", "include linked git worktrees (hidden by default)")
    .option("--json", "machine-readable output")
    .action((options: { tech?: string; notesOnly?: boolean; worktrees?: boolean; json?: boolean }) =>
      onInvoke({
        name: "list",
        technology: options.tech,
        notesOnly: options.notesOnly,
        worktrees: options.worktrees,
        json: options.json,
      }),
    );

  program
    .command("show")
    .description("Show repository details")
    .argument("<repo>")
    .option("--json", "machine-readable output")
    .action((repo: string, options: { json?: boolean }) =>
      onInvoke({ name: "show", repo, json: options.json }),
    );

  program
    .command("search")
    .description("Full-text search across names, descriptions, notes and READMEs")
    .argument("<query...>", "words to search for")
    .option("--tech <technology>", "only repositories tagged with this technology")
    .option("--notes-only", "only repositories that have notes")
    .option("--worktrees", "include linked git worktrees (hidden by default)")
    .option("--limit <count>", "most results to return", parsePositiveInt)
    .option("--json", "machine-readable output")
    .action(
      (
        words: string[],
        options: { tech?: string; notesOnly?: boolean; worktrees?: boolean; limit?: number; json?: boolean },
      ) =>
        onInvoke({
          name: "search",
          query: words.join(" "),
          technology: options.tech,
          notesOnly: options.notesOnly,
          worktrees: options.worktrees,
          limit: options.limit,
          json: options.json,
        }),
    );

  program
    .command("reindex")
    .description("Rebuild the Meilisearch index from the scanned repositories and their READMEs")
    .action(() => onInvoke({ name: "reindex" }));

  program
    .command("scan")
    .description("Refresh repository metadata")
    .action(() => onInvoke({ name: "scan" }));

  program
    .command("migrate")
    .description("Bring the databases up to this version's schema (the web app also does this when it starts)")
    .action(() => onInvoke({ name: "migrate" }));

  program
    .command("tui")
    .description("Launch the interactive terminal UI")
    .action(() => onInvoke({ name: "tui" }));

  const open = program.command("open").description("Open repositories in external tools");
  open
    .command("code")
    .description("Open a repository in VS Code")
    .argument("<repo>")
    .action((repo: string) => onInvoke({ name: "open-code", repo }));
  open
    .command("remote")
    .description("Open a repository remote in your browser")
    .argument("<repo>")
    .action((repo: string) => onInvoke({ name: "open-remote", repo }));

  const notes = program.command("notes").description("Manage notes");
  notes
    .command("edit")
    .description("Edit repository notes")
    .argument("<repo>")
    .action((repo: string) => onInvoke({ name: "notes-edit", repo }));

  const dependabot = program.command("dependabot").description("Watch Dependabot pull requests on your starred repositories");
  dependabot
    .command("check")
    .description("Report which open Dependabot PRs on starred repositories can be merged and which need work")
    .option("--json", "machine-readable output")
    .option("--no-save", "do not store the result as the newest run")
    .action((options: { json?: boolean; save: boolean }) => onInvoke({ name: "dependabot-check", json: options.json, save: options.save }));
  dependabot
    .command("show")
    .description("Show the newest stored Dependabot check without contacting GitHub")
    .option("--json", "machine-readable output")
    .action((options: { json?: boolean }) => onInvoke({ name: "dependabot-show", json: options.json }));

  dependabot
    .command("dismiss")
    .description("Put a Dependabot PR aside so reports and the badge leave it out")
    .argument("<pr>", "owner/repo#number, as printed in the report", parsePrRef)
    .option("--until <date>", "bring it back on this date (e.g. 2026-12-01); default is until the PR closes")
    .action((pr: DependabotPrRef, options: { until?: string }) => onInvoke({ name: "dependabot-dismiss", pr, until: options.until }));
  dependabot
    .command("restore")
    .description("Bring a dismissed Dependabot PR back")
    .argument("<pr>", "owner/repo#number", parsePrRef)
    .action((pr: DependabotPrRef) => onInvoke({ name: "dependabot-restore", pr }));

  const ai = program.command("ai").description("The AI features (Ask panel, Dependabot notes)");
  ai.command("status")
    .description("Say whether AI is on and where that comes from (scripts/deploy.sh uses --json)")
    .option("--json", "machine-readable output")
    .action((options: { json?: boolean }) => onInvoke({ name: "ai-status", json: options.json }));

  // `status` reports the switch, so it works with appsec off, as the Settings toggle does. Every other appsec command
  // stops with "appsec is off" while it is off (see `main`).
  const appsec = program.command("appsec").description("Application security (the Security page and repository tab)");
  appsec
    .command("status")
    .description("Say whether application security is on and where that comes from")
    .option("--json", "machine-readable output")
    .action((options: { json?: boolean }) => onInvoke({ name: "appsec-status", json: options.json }));
  const watch = appsec.command("watch").description("The repositories appsec watches (only the ones you add)");
  watch
    .command("add")
    .description("Watch repositories, recording their lineage, refs and releases")
    .argument("<repos...>", "paths or names, as `gitlib list` shows them")
    .action((repos: string[]) => onInvoke({ name: "appsec-watch-add", repos }));
  watch
    .command("remove")
    .description("Stop watching repositories; what gitlib recorded about them is kept")
    .argument("<repos...>", "paths or names of watched repositories")
    .action((repos: string[]) => onInvoke({ name: "appsec-watch-remove", repos }));
  watch
    .command("list")
    .description("List watched repositories, after a sync that follows any that moved")
    .option("--json", "machine-readable output")
    .option("--no-sync", "only read what is recorded; do not scan or look at the repositories")
    .action((options: { json?: boolean; sync: boolean }) => onInvoke({ name: "appsec-watch-list", json: options.json, sync: options.sync }));
  watch
    .command("relink")
    .description("Point a watched repository at where it lives now, after a move gitlib did not follow")
    .argument("<repo>", "the watched repository's old path")
    .argument("<path>", "its new path or name, as `gitlib list` shows it")
    .action((repo: string, path: string) => onInvoke({ name: "appsec-watch-relink", repo, path }));
  appsec
    .command("releases")
    .description("List a watched repository's releases and when each shipped")
    .argument("<repo>", "a watched repository's path or name")
    .option("--json", "machine-readable output")
    .action((repo: string, options: { json?: boolean }) => onInvoke({ name: "appsec-releases", repo, json: options.json }));
  appsec
    .command("scan")
    .description(
      "Scan watched repositories now: each default-branch tip and tag whose commit has no scan yet, the tip again when the runner's scanners or rules are newer than its scan, then match new SBOMs",
    )
    .argument("[repo]", "one watched repository's path or name (default: every watched repository)")
    .option("--rescan", "also rescan tags whose scan was made with older scanners or rules than the runner has now")
    .action((repo: string | undefined, options: { rescan?: boolean }) =>
      onInvoke({ name: "appsec-scan", ...(repo ? { repo } : {}), ...(options.rescan ? { rescan: true } : {}) }),
    );
  appsec
    .command("results")
    .description("Show what scans found in a watched repository: each tip and tag's SBOM, match run and vulnerable packages")
    .argument("<repo>", "a watched repository's path or name")
    .option("--json", "machine-readable output")
    .action((repo: string, options: { json?: boolean }) => onInvoke({ name: "appsec-results", repo, json: options.json }));
  appsec
    .command("rematch")
    .description("Match every SBOM at a watched tip or tag again, against the scan runner's newest advisory databases")
    .action(() => onInvoke({ name: "appsec-rematch" }));
  const issues = appsec
    .command("issues")
    .description("Dependency, secret, code and infrastructure issues and their triage (who suppressed or rotated what, when and why)");
  issues
    .command("list")
    .description("List a watched repository's open and suppressed issues and the secrets committed in it, with their age")
    .argument("<repo>", "a watched repository's path or name")
    .option("--all", "also issues only in tags and those no longer found")
    .option("--kind <kind>", "only dependency, secret, code or infrastructure issues (default: all)")
    .option("--json", "machine-readable output")
    .action((repo: string, options: { all?: boolean; json?: boolean; kind?: string }) =>
      onInvoke({ name: "appsec-issues-list", repo, all: options.all, json: options.json, ...(options.kind ? { kind: options.kind } : {}) }),
    );
  issues
    .command("show")
    .description("Show one issue: where it is, the statements in force and its history")
    .argument("<issue>", "the issue's id, or its first 6 or more characters")
    .option("--json", "machine-readable output")
    .action((issue: string, options: { json?: boolean }) => onInvoke({ name: "appsec-issues-show", issue, json: options.json }));
  issues
    .command("suppress")
    .description("Record an OpenVEX statement about an issue; not_affected and fixed suppress it")
    .argument("<issue>", "the issue's id, or its first 6 or more characters")
    .option("--status <status>", "not_affected, affected, fixed or under_investigation", "not_affected")
    .option(
      "--justification <justification>",
      "for not_affected: component_not_present, vulnerable_code_not_present, vulnerable_code_not_in_execute_path, vulnerable_code_cannot_be_controlled_by_adversary or inline_mitigations_already_exist",
    )
    .option("--reason <text>", "why, in your words (required for affected, or for not_affected without a justification)")
    .option("--from <time>", "when it starts to hold (default now; earlier is shown as backdated)")
    .option("--until <time>", "when it expires (default never)")
    .option("--only <repo>", "cover this watched copy only, instead of every copy of the repository")
    .action((issue: string, options: { status: string; justification?: string; reason?: string; from?: string; until?: string; only?: string }) =>
      onInvoke({ name: "appsec-issues-suppress", issue, ...options }),
    );
  issues
    .command("rotation")
    .description("Set a secret's rotation status: not_rotated, in_progress, rotated or not_a_secret")
    .argument("<issue>", "the secret issue's id, or its first 6 or more characters")
    .argument("<status>", "not_rotated, in_progress, rotated or not_a_secret")
    .option("--reason <text>", "what was rotated and where, or why it is not a secret (required for not_a_secret)")
    .option("--at <time>", "when it happened (default now; earlier is shown as backdated)")
    .action((issue: string, status: string, options: { reason?: string; at?: string }) => onInvoke({ name: "appsec-issues-rotation", issue, status, ...options }));
  issues
    .command("unsuppress")
    .description("Withdraw the statement on an issue, so it is open again")
    .argument("<issue>", "the issue's id, or its first 6 or more characters")
    .option("--only <repo>", "withdraw the statement made for this watched copy only")
    .option("--reason <text>", "why")
    .action((issue: string, options: { only?: string; reason?: string }) => onInvoke({ name: "appsec-issues-unsuppress", issue, ...options }));
  issues
    .command("merge")
    .description("Merge an issue into another of the same repository, to triage them as one")
    .argument("<issue>", "the issue to merge")
    .argument("<into>", "the issue to merge it into")
    .option("--reason <text>", "why")
    .action((issue: string, into: string, options: { reason?: string }) => onInvoke({ name: "appsec-issues-merge", issue, into, ...options }));
  issues
    .command("unmerge")
    .description("Undo a merge, so the issue is its own again")
    .argument("<issue>", "the merged issue")
    .option("--reason <text>", "why")
    .action((issue: string, options: { reason?: string }) => onInvoke({ name: "appsec-issues-unmerge", issue, ...options }));
  issues
    .command("split")
    .description("Move one advisory's occurrences out of a dependency issue into their own issue")
    .argument("<issue>", "the issue")
    .argument("<advisory>", "the advisory id to split off, e.g. GHSA-xxxx-xxxx-xxxx")
    .option("--reason <text>", "why")
    .action((issue: string, advisory: string, options: { reason?: string }) => onInvoke({ name: "appsec-issues-split", issue, advisory, ...options }));
  issues
    .command("sync")
    .description("Sort findings at watched tips and tags into issues now (scans and re-matches do this at their end)")
    .action(() => onInvoke({ name: "appsec-issues-sync" }));
  appsec
    .command("secret-key")
    .description("Show the secret-hashing key's id and whether recorded secrets were hashed with it; --new starts a key when there is none")
    .option("--new", "make a new key when there is none, even though secrets were hashed with a lost one (they become new issues)")
    .option("--json", "machine-readable output")
    .action((options: { new?: boolean; json?: boolean }) => onInvoke({ name: "appsec-secret-key", new: options.new, json: options.json }));
  appsec
    .command("aliases")
    .description("Correct the advisory feed's aliases: say two advisories are the same vulnerability, are different, or withdraw that")
    .argument("<same|different|withdraw>", "the correction")
    .argument("<advisory>", "one advisory id")
    .argument("<other>", "the other advisory id")
    .option("--reason <text>", "why")
    .action((kind: string, a: string, b: string, options: { reason?: string }) => onInvoke({ name: "appsec-aliases", kind, a, b, ...options }));
  const rules = appsec.command("rules").description("The rules code and infrastructure scans report, and which ids are one rule renamed");
  rules
    .command("list")
    .description("List rule aliases, and the rules scans have reported with their stable ids")
    .option("--json", "machine-readable output")
    .action((options: { json?: boolean }) => onInvoke({ name: "appsec-rules-list", json: options.json }));
  rules
    .command("alias")
    .description("Say a rule is an older rule under a new id, so its findings keep their issues (scans record most of these themselves)")
    .argument("<scanner>", "the scanner, e.g. opengrep or trivy")
    .argument("<rule>", "the rule's id now")
    .argument("<old-rule>", "the id it had")
    .option("--reason <text>", "why")
    .option("--withdraw", "withdraw the alias instead")
    .action((scanner: string, rule: string, aliasOf: string, options: { reason?: string; withdraw?: boolean }) =>
      onInvoke({ name: "appsec-rules-alias", scanner, rule, aliasOf, ...options }),
    );
  appsec
    .command("cve")
    .description("Which watched repositories, at which commits and refs, include a package affected by a vulnerability, and since when")
    .argument("<id>", "any id of the vulnerability: CVE-…, GHSA-…, PYSEC-…, GO-…")
    .option("--json", "machine-readable output")
    .option("--as-of <time>", "what gitlib knew at this time, e.g. 2026-12-01T15:00:00Z")
    .action((id: string, options: { json?: boolean; asOf?: string }) =>
      onInvoke({ name: "appsec-cve", id, json: options.json, ...(options.asOf ? { asOf: options.asOf } : {}) }),
    );
  appsec
    .command("release-report")
    .description("For a release: what gitlib knew when it shipped, what was public then, what is known now, and what was learned since")
    .argument("<repo>", "a watched repository's path or name")
    .argument("<tag>", "the release's tag, e.g. v1.2.0")
    .option("--json", "machine-readable output")
    .action((repo: string, tag: string, options: { json?: boolean }) => onInvoke({ name: "appsec-release-report", repo, tag, json: options.json }));
  appsec
    .command("sbom")
    .description("A commit's SBOM: its packages, and the base images its Dockerfiles name (--image for one image's packages)")
    .argument("<repo>", "a watched repository's path or name")
    .argument("[ref]", "a tag, the default branch or tip (the default), or a scanned commit's id")
    .option("--image <image>", "a base image's digest or name: list its SBOM's packages instead")
    .option("--json", "machine-readable output")
    .action((repo: string, ref: string | undefined, options: { image?: string; json?: boolean }) =>
      onInvoke({ name: "appsec-sbom", repo, ...(ref ? { ref } : {}), ...options }),
    );
  appsec
    .command("sbom-diff")
    .description("What changed between two releases or commits: packages added, removed and changed, base images, issues fixed and introduced")
    .argument("<repo>", "a watched repository's path or name")
    .argument("<from>", "a tag, tip, or a scanned commit's id")
    .argument("<to>", "a tag, tip, or a scanned commit's id")
    .option("--json", "machine-readable output")
    .action((repo: string, from: string, to: string, options: { json?: boolean }) => onInvoke({ name: "appsec-sbom-diff", repo, from, to, json: options.json }));
  appsec
    .command("export")
    .description(
      "Export an SBOM (cyclonedx, spdx), findings (sarif, json, csv) or triage (OpenVEX) to stdout or a file. Secrets export by id, place and rotation status only",
    )
    .argument("<what>", "sbom, findings or vex")
    .argument("[repo]", "a watched repository's path or name (findings and vex: every watched repository when left out)")
    .argument("[ref]", "sbom: a tag, tip (the default) or a scanned commit's id")
    .option("--format <format>", "sbom: cyclonedx (default) or spdx; findings: sarif (default), json or csv")
    .option("--image <image>", "sbom: a base image's digest or name at that commit")
    .option("--as-of <time>", "vex: the statements in force at this time, as recorded by then")
    .option("-o, --output <file>", "write to this file (or into this folder) instead of stdout")
    .action((what: string, repo: string | undefined, ref: string | undefined, options: { format?: string; image?: string; asOf?: string; output?: string }) =>
      onInvoke({ name: "appsec-export", what, ...(repo ? { repo } : {}), ...(ref ? { ref } : {}), ...options }),
    );
  appsec
    .command("ship-time")
    .description("Set when a release shipped by hand; it takes precedence over the forge's time")
    .argument("<repo>", "a watched repository's path or name")
    .argument("<tag>", "the release's tag, e.g. v1.2.0")
    .argument("[time]", "when it shipped, e.g. 2026-12-01T15:00:00Z")
    .option("--clear", "remove the hand-set time")
    .action((repo: string, tag: string, time: string | undefined, options: { clear?: boolean }) =>
      onInvoke({ name: "appsec-ship-time", repo, tag, time, clear: options.clear }),
    );

  const planning = program.command("planning").description("Manage gitlib's own planning data (issues)");
  planning
    .command("backup")
    .description("Snapshot planning.db, which cannot be rebuilt by rescanning")
    .argument("[path]", "file to write (default: <gitlib home>/backups/planning-<timestamp>.db)")
    .action((destination: string | undefined) => onInvoke({ name: "planning-backup", destination }));
  planning
    .command("repos")
    .description("List the repos planning data refers to, and any it can no longer find")
    .option("--json", "machine-readable output")
    .action((options: { json?: boolean }) => onInvoke({ name: "planning-repos", json: options.json }));
  planning
    .command("rename")
    .description("Change the short name a repo's issues are shown under (name#3)")
    .argument("<repo>", "the repo's current short name or path")
    .argument("<name>", "the new short name")
    .action((repo: string, slug: string) => onInvoke({ name: "planning-rename", repo, slug }));
  planning
    .command("relink")
    .description("Point a repo's issues and projects at where the repo lives now, after a move gitlib did not follow")
    .argument("<repo>", "the repo's short name or old path")
    .argument("<path>", "the repo's new path or name, as `gitlib list` shows it")
    .action((repo: string, path: string) => onInvoke({ name: "planning-relink", repo, path }));
  planning
    .command("archive")
    .description("Put a repo away: its issues and projects are kept but hidden, and it takes no new issues")
    .argument("<repo>", "the repo's short name or path")
    .action((repo: string) => onInvoke({ name: "planning-archive", repo }));
  planning
    .command("restore")
    .description("Bring an archived repo and its issues back")
    .argument("<repo>", "the repo's short name or path")
    .action((repo: string) => onInvoke({ name: "planning-restore", repo }));

  const backup = program.command("backup").description("Back up and restore all gitlib data (config, notes, planning, appsec)");
  backup
    .command("create")
    .description("Write a verified .tar.gz of config.toml, gitlib.db, planning.db and, once it exists, appsec.db")
    .argument("[dir]", "directory to write into (default: $GITLIB_BACKUP_DIR, else <gitlib home>/backups)")
    .option("--keep <n>", "afterwards delete all but the newest <n> backups in that directory", parsePositiveInt)
    .action((directory: string | undefined, options: { keep?: number }) =>
      onInvoke({ name: "backup-create", directory, keep: options.keep }),
    );
  backup
    .command("verify")
    .description("Check an archive's checksums, SQLite integrity and schema version without restoring it")
    .argument("<archive>")
    .action((archive: string) => onInvoke({ name: "backup-verify", archive }));
  backup
    .command("restore")
    .description("Replace this gitlib's data with an archive (stop the web app first)")
    .argument("<archive>")
    .option("--yes", "actually restore; without it the archive is only verified and described")
    .action((archive: string, options: { yes?: boolean }) =>
      onInvoke({ name: "backup-restore", archive, yes: options.yes }),
    );

  return program;
}

function describeManifest(manifest: BackupManifest): string[] {
  const counts = Object.entries(manifest.summary).map(([key, value]) => `${value} ${key}`);
  return [
    `  created   ${manifest.createdAt} on ${manifest.hostname}${manifest.createdBy ? ` (${manifest.createdBy})` : ""}`,
    `  files     ${manifest.files.map((file) => file.name).join(", ")}`,
    ...(counts.length > 0 ? [`  contents  ${counts.join(", ")}`] : []),
  ];
}

const formatBytes = (bytes: number): string => (bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KiB`);

/** These work on the data files directly, so they must not go through `createApplication` (it creates them). */
function runBackupCommand(
  invocation: BackupInvocation,
  env: Env,
  print: (text: string) => void,
): number {
  const appHome = getAppHome(env);
  switch (invocation.name) {
    case "backup-create": {
      const directory = path.resolve(invocation.directory ?? getBackupDir(env));
      const result = createBackup(appHome, path.join(directory, backupFileName()), { createdBy: `gitlib ${VERSION}` });
      print(`Backed up ${appHome} to ${result.path} (${formatBytes(result.bytes)}).`);
      for (const line of describeManifest(result.manifest)) print(line);
      if (invocation.keep !== undefined) {
        const removed = pruneBackups(directory, invocation.keep);
        if (removed.length > 0) print(`Removed ${removed.length} older backup${removed.length === 1 ? "" : "s"} (keeping ${invocation.keep}).`);
      }
      return 0;
    }
    case "backup-verify": {
      const manifest = verifyBackup(invocation.archive);
      print(`${invocation.archive} is a valid backup.`);
      for (const line of describeManifest(manifest)) print(line);
      return 0;
    }
    case "backup-restore": {
      const manifest = verifyBackup(invocation.archive);
      if (!invocation.yes) {
        print(`${invocation.archive} is a valid backup:`);
        for (const line of describeManifest(manifest)) print(line);
        print(`\nRestoring would replace the data in ${appHome}. Stop the web app, then re-run with --yes.`);
        return 1;
      }
      const result = restoreBackup(invocation.archive, appHome, { safetyDir: getBackupDir(env) });
      print(`Restored ${result.restored.join(", ")} into ${appHome}.`);
      if (result.kept.length > 0) print(`Left ${result.kept.join(", ")} as ${result.kept.length === 1 ? "it was" : "they were"}: the backup does not include ${result.kept.length === 1 ? "it" : "them"}.`);
      for (const line of describeManifest(result.manifest)) print(line);
      print(result.safetyBackup ? `The previous data was saved to ${result.safetyBackup}.` : "There was no existing data to save.");
      print("The search index is derived data: restart the web app (or run `gitlib reindex`) to rebuild it.");
      return 0;
    }
  }
}

async function execute(
  invocation: Exclude<Invocation, BackupInvocation | AppsecInvocation | { name: "migrate" } | { name: "ai-status" } | { name: "appsec-status" }>,
  app: GitLibApp,
  env: Env,
  print: (text: string) => void,
  printError: (text: string) => void,
  color: boolean,
): Promise<number> {
  switch (invocation.name) {
    case "list": {
      const repositories = app.listRepositories({
        technology: invocation.technology ?? null,
        notesOnly: invocation.notesOnly ?? false,
        includeWorktrees: invocation.worktrees ?? false,
      });
      print(invocation.json ? renderJson(repositories.map(repoToDict)) : renderTable(repositories));
      return 0;
    }
    case "show": {
      const repository = app.showRepository(invocation.repo);
      print(invocation.json ? renderJson(repoToDict(repository)) : renderDetail(repository));
      return 0;
    }
    case "search": {
      const result = await app.searchRepositories(invocation.query, {
        technology: invocation.technology ?? null,
        notesOnly: invocation.notesOnly ?? false,
        includeWorktrees: invocation.worktrees ?? false,
        limit: invocation.limit,
      });
      if (result.notice) printError(`Using basic matching: ${result.notice}`);
      print(invocation.json ? renderJson(searchResultToDict(invocation.query, result)) : renderSearchResults(result, color));
      return 0;
    }
    case "reindex": {
      const count = await app.reindexSearch();
      print(`Indexed ${count} ${count === 1 ? "repository" : "repositories"} for search.`);
      return 0;
    }
    case "scan": {
      print(`Scanned ${app.refresh().length} repositories.`);
      if (app.search.enabled) {
        try {
          const count = await app.reindexSearch();
          print(`Indexed ${count} ${count === 1 ? "repository" : "repositories"} for search.`);
        } catch (error) {
          if (!(error instanceof SearchUnavailableError)) throw error;
          printError(`Search index not updated: ${error.message}`);
        }
      }
      return 0;
    }
    case "tui": {
      let runTui: typeof import("./tui/index.js").runTui;
      try {
        ({ runTui } = await import("./tui/index.js"));
      } catch (error) {
        printError(`Unable to start TUI: ${(error as Error).message}`);
        return 1;
      }
      await runTui(app);
      return 0;
    }
    case "open-code": {
      const repository = app.openRepositoryInVscode(invocation.repo, true);
      print(`Opened ${repository.relativePath} in VS Code.`);
      return 0;
    }
    case "open-remote": {
      const { repo, remote } = app.openRepositoryRemote(invocation.repo, true);
      print(`Opened ${remote.name} for ${repo.relativePath}.`);
      return 0;
    }
    case "notes-edit": {
      const current = app.showRepository(invocation.repo);
      const updated = editNotes(current.notes, env);
      const repository = app.editRepositoryNotes(invocation.repo, updated);
      print(`Updated notes for ${repository.relativePath}.`);
      if (app.search.enabled) {
        try {
          await app.syncRepositorySearch(invocation.repo);
        } catch (error) {
          if (!(error instanceof SearchUnavailableError)) throw error;
          printError(`Search index not updated: ${error.message}`);
        }
      }
      return 0;
    }
    case "dependabot-check": {
      const now = new Date();
      const dismissals = app.listDependabotDismissals();
      // A stored check also takes the lock that keeps the web button and the schedule from running at the same time.
      const stored = invocation.save ? await app.runDependabotCheck({ trigger: "cli", now }) : null;
      const report = stored?.report ?? (await app.checkDependabot({ now }));
      const run = stored ? { id: stored.id, trigger: stored.trigger } : null;
      print(
        invocation.json
          ? renderJson(dependabotReportToDict(report, { run, dismissals, now }))
          : renderDependabotReport(report, {
              color,
              dismissals,
              now,
              footer: stored ? [`Saved as run ${stored.id}; read it again with \`gitlib dependabot show\`.`] : [],
            }),
      );
      // A report that could not cover every owner is not a clean bill of health, so a scheduler can notice.
      return report.errors.length > 0 ? 1 : 0;
    }
    case "dependabot-show": {
      const stored = app.latestDependabotRun();
      if (!stored) {
        printError("No Dependabot check has been saved yet. Run `gitlib dependabot check` first.");
        return 1;
      }
      const now = new Date();
      const dismissals = app.listDependabotDismissals();
      const run = { id: stored.id, trigger: stored.trigger };
      print(
        invocation.json
          ? renderJson(dependabotReportToDict(stored.report, { run, dismissals, now }))
          : renderDependabotReport(stored.report, {
              color,
              dismissals,
              now,
              header: [`Stored run ${stored.id}, started by ${TRIGGER_NAMES[stored.trigger]}; GitHub was not contacted.`, ""],
            }),
      );
      return 0;
    }
    case "dependabot-dismiss": {
      const { repo, number } = invocation.pr;
      const dismissal = app.dismissDependabotPr(repo, number, invocation.until ?? null);
      print(
        dismissal.snoozedUntil
          ? `Put ${repo}#${number} aside until ${dismissal.snoozedUntil}.`
          : `Put ${repo}#${number} aside until it closes. Bring it back with \`gitlib dependabot restore ${repo}#${number}\`.`,
      );
      return 0;
    }
    case "dependabot-restore": {
      app.restoreDependabotPr(invocation.pr.repo, invocation.pr.number);
      print(`${invocation.pr.repo}#${invocation.pr.number} is no longer put aside.`);
      return 0;
    }
    case "planning-backup": {
      print(`Backed up the planning database to ${app.backupPlanning(invocation.destination)}.`);
      return 0;
    }
    case "planning-repos": {
      // Scanning first follows any repo that moved and makes "not found" current.
      app.refresh();
      const repos = app.listPlanningRepos();
      if (invocation.json) {
        print(renderJson(repos.map(({ id, slug, path, found, archivedAt }) => ({ id, slug, path, found, archivedAt }))));
        return 0;
      }
      print(renderPlanningRepos(repos));
      const lost = repos.filter((repo) => !repo.found && repo.archivedAt === null);
      if (lost.length > 0) {
        print("");
        print(`If a repo moved, relink it with \`gitlib planning relink ${lost[0]!.slug} <new path>\`.`);
      }
      return 0;
    }
    case "planning-rename": {
      const repo = app.renamePlanningRepo(invocation.repo, invocation.slug);
      print(`Issues in ${repo.path} are now shown as ${repo.slug}#<number>.`);
      return 0;
    }
    case "planning-relink": {
      app.refresh();
      const repo = app.relinkPlanningRepo(invocation.repo, invocation.path);
      print(`Relinked ${repo.slug} to ${repo.path}; its issues and projects moved with it.`);
      return 0;
    }
    case "planning-archive": {
      const repo = app.archivePlanningRepo(invocation.repo);
      print(`Archived ${repo.slug}. Its issues are kept but hidden; bring them back with \`gitlib planning restore ${repo.slug}\`.`);
      return 0;
    }
    case "planning-restore": {
      const repo = app.restorePlanningRepo(invocation.repo);
      print(`Restored ${repo.slug} and its issues.`);
      return 0;
    }
  }
}

/**
 * Opening the stores applies any pending migrations, so this only opens them, with no search, chat or GitHub
 * backend, and reports what changed. scripts/deploy.sh runs it with the web app stopped, so a migration that
 * fails stops the deploy with its own message instead of surfacing as an unhealthy web container.
 */
function runMigrate(env: Env, io: CliIo, print: (text: string) => void): number {
  const { planningDbPath } = loadConfig(env);
  const before = readPlanningSchemaVersion(planningDbPath);
  createApplication(env, io.system, null, null, null);
  const after = readPlanningSchemaVersion(planningDbPath) ?? 0;
  if (before === null) print(`Created the planning database at schema version ${after}.`);
  else if (before === after) print(`Databases are up to date (planning schema version ${after}).`);
  else print(`Upgraded the planning database from schema version ${before} to ${after}.`);
  return 0;
}

const AI_SOURCES = {
  env: "GITLIB_AI_ENABLED",
  settings: "the Settings page",
  config: "[ai] enabled in config.toml",
  default: "no AI setting anywhere, so it is off by default",
} as const;

/** Reads only the config, so it opens no database and contacts nothing. */
function runAiStatus(invocation: { json?: boolean }, env: Env, print: (text: string) => void): number {
  const { ai } = loadConfig(env);
  if (invocation.json) {
    print(JSON.stringify({ enabled: ai.enabled, source: ai.source }));
    return 0;
  }
  print(`AI is ${ai.enabled ? "on" : "off"} (${AI_SOURCES[ai.source]}).`);
  if (!ai.enabled) {
    print("Turn it on in Settings > AI, with [ai] enabled = true in config.toml, or with GITLIB_AI_ENABLED=true.");
  }
  return 0;
}

const APPSEC_SOURCES = {
  env: "GITLIB_APPSEC_ENABLED",
  settings: "the Settings page",
  config: "[appsec] enabled in config.toml",
  default: "no appsec setting anywhere, so it is off by default",
} as const;

/** Reads only the config, so it opens no database and contacts nothing. */
function runAppsecStatus(invocation: { json?: boolean }, env: Env, print: (text: string) => void): number {
  const { appsec } = loadConfig(env);
  if (invocation.json) {
    print(JSON.stringify({ enabled: appsec.enabled, source: appsec.source }));
    return 0;
  }
  print(`Application security is ${appsec.enabled ? "on" : "off"} (${APPSEC_SOURCES[appsec.source]}).`);
  if (!appsec.enabled) print(APPSEC_TURN_ON);
  return 0;
}

/**
 * Every appsec command but `status` stops here while appsec is off, before anything is opened or scanned: off means
 * nothing appsec runs (docs/appsec-v1-plan.md, "Rules for every step").
 */
function appsecIsOff(invocation: AppsecInvocation, env: Env, printError: (text: string) => void): boolean {
  if (loadConfig(env).appsec.enabled) return false;
  printError(`Application security is off, so \`gitlib ${APPSEC_COMMAND_WORDS[invocation.name]}\` does nothing. ${APPSEC_TURN_ON}`);
  return true;
}

/** Runs the CLI and resolves with the process exit code. */
export async function main(argv: readonly string[], io: CliIo = {}): Promise<number> {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const print = (text: string) => void stdout.write(`${text}\n`);
  const printError = (text: string) => void stderr.write(`${text}\n`);

  let invocation: Invocation | undefined;
  const program = buildProgram(
    { out: (text) => void stdout.write(text), err: (text) => void stderr.write(text) },
    (value) => {
      invocation = value;
    },
  );

  try {
    program.parse(argv, { from: "user" });
  } catch (error) {
    if (error instanceof CommanderError) return error.exitCode;
    throw error;
  }

  if (!invocation) {
    stderr.write(program.helpInformation());
    return 1;
  }

  const env: Env = { ...process.env, ...io.env };

  try {
    if (isBackupInvocation(invocation)) return runBackupCommand(invocation, env, print);
    if (invocation.name === "migrate") return runMigrate(env, io, print);
    if (invocation.name === "ai-status") return runAiStatus(invocation, env, print);
    if (invocation.name === "appsec-status") return runAppsecStatus(invocation, env, print);
    if (isAppsecInvocation(invocation) && appsecIsOff(invocation, env, printError)) return 1;
    const app = createApplication(env, io.system, io.searchBackend, undefined, io.dependabotBackend);
    if (isAppsecInvocation(invocation)) return await runAppsecCommand(invocation, app, print, { env, ...(io.scanRunner ? { scanRunner: io.scanRunner } : {}) });
    const color = Boolean((stdout as { isTTY?: boolean }).isTTY) && !env["NO_COLOR"];
    return await execute(invocation, app, env, print, printError, color);
  } catch (error) {
    if (error instanceof GitLibError) {
      printError(error.message);
      return 1;
    }
    throw error;
  }
}
