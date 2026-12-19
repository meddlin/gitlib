import {
  inspectLineage,
  loadGitRemotes,
  resolveDefaultBranch,
  type GitLibApp,
  type LineageProblem,
  type LineageReport,
  type RepoRecord,
} from "@gitlib/core";
import type { Actor, AppsecDatabase, FactWriter, Recording, RecordingOutcome } from "../db/database.js";
import { isoTime } from "../db/time.js";
import { forgeRefOfRemote, forgeRepositoryKey, releaseRemotes, type ForgeClient, type ForgeReleaseList, type ForgeRepository } from "./forge.js";
import { readTags } from "./git.js";
import { isLocalCopyKey, type ForgeCopyKey, type LocalCopyKey } from "./keys.js";
import {
  copyLineages,
  forgeCopies,
  localCopies,
  readerOf,
  refsOf,
  releaseRowsOf,
  remotesOf,
  watchedCopies,
  type FactReader,
} from "./read.js";

/** What identity work needs: the gitlib app (scanned repos, git), appsec.db, and optionally a forge client. */
export interface IdentityContext {
  app: GitLibApp;
  db: AppsecDatabase;
  /**
   * Looks up forge copies and forge release times. Without one (the CLI), forge facts are left as they were: links
   * are neither added nor removed, so a sync from the CLI never undoes what the web app found.
   */
  forge?: ForgeClient | null;
}

/** Who asked for a sync; kept in its recording's detail. */
export type SyncTrigger = "cli" | "web" | "watch" | "relink" | "rescan" | "schedule";

/** Syncs are observations gitlib makes on its own behalf, whoever asked. */
export const IDENTITY_SYNC_ACTOR: Actor = "job:identity-sync";
const SYNC_SOURCE = "gitlib identities (lineage, copies, refs, releases)";
const MOVES_SOURCE = "gitlib follows moved clones";

/** How one watched copy looked to a sync. */
export interface CopySyncReport {
  copy: LocalCopyKey;
  /** Where it is, after any move this sync followed. */
  path: string;
  /** Where it was before this sync followed it to `path`, or null. */
  movedFrom: string | null;
  /** False when no scanned repo is at `path`: it moved somewhere gitlib could not tell, or was deleted. */
  found: boolean;
  /** Why it has no lineage root, or null when it has one (or was not found). */
  problem: LineageProblem | null;
  /** What could not be looked up (a forge that did not answer, a remote git could not list). */
  errors: string[];
}

export interface SyncResult {
  /** The job's outcome row. */
  recording: Recording;
  outcome: RecordingOutcome;
  copies: CopySyncReport[];
}

export interface MovedCopy {
  copy: LocalCopyKey;
  from: string;
  to: string;
}

interface RemoteSeen {
  remote: string;
  /** False when the remote's forge could not be asked or is not one this client talks to: its link is left alone. */
  checked: boolean;
  forge: ForgeRepository | null;
}

interface Observation {
  report: CopySyncReport;
  lineage: LineageReport | null;
  /** Desired refs: the default branch and every tag. Null when git could not read them. */
  refs: Map<string, string> | null;
  /** Each tag's own date (tagger date, else commit date), by full ref name, for the tags git gave one. */
  tagDates: Map<string, string>;
  /** Null when remotes were not looked at (no forge client, or git could not list them). */
  remotes: RemoteSeen[] | null;
  /**
   * The releases of the forge repositories that ship times come from (see `releaseRemotes`), each when it could be
   * listed.
   */
  releases: { forgeCopy: ForgeCopyKey; list: ForgeReleaseList }[];
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The watched copies that are no longer at their path and certainly moved somewhere gitlib scanned, by the matching
 * planning uses (`GitLibApp.followMovedRepos`): the lineage root recorded for the copy is held by exactly one
 * unclaimed repo, and no other lost copy could be that repo. Every path a known copy is at, watched or not, is claimed.
 */
function planMoves(app: GitLibApp, read: FactReader, repositories: readonly RepoRecord[]): MovedCopy[] {
  const known = localCopies(read);
  const watched = watchedCopies(read);
  const lineages = copyLineages(read);
  const scanned = new Set(repositories.map((repo) => repo.relativePath));
  const lost = [...watched.keys()].flatMap((copy) => {
    const row = known.get(copy);
    const root = lineages.get(copy)?.lineage_root ?? null;
    return row && root && !scanned.has(row.path) ? [{ item: copy, root }] : [];
  });
  if (lost.length === 0) return [];
  const claimed = [...known.values()].map((row) => row.path);
  return app.followMovedRepos(lost, claimed, repositories).flatMap(({ item, repo }) =>
    isLocalCopyKey(item) ? [{ copy: item, from: known.get(item)!.path, to: repo.relativePath }] : [],
  );
}

function writeMoves(facts: FactWriter, moves: readonly MovedCopy[]): MovedCopy[] {
  const current = localCopies(readerOf(facts.db));
  const written: MovedCopy[] = [];
  for (const move of moves) {
    // Another writer may have followed it already.
    if (current.get(move.copy)?.path !== move.from) continue;
    facts.insert("local_copies", { copy: move.copy, path: move.to });
    written.push(move);
  }
  return written;
}

/**
 * Follows watched copies that moved, writing only when there is a move to record. `watchRepos` calls this before it
 * adds anything, so a clone that moved keeps its copy key rather than being added again as a new copy.
 */
export function followMoves(ctx: IdentityContext, repositories: readonly RepoRecord[] = ctx.app.loadRepositories()): MovedCopy[] {
  const moves = planMoves(ctx.app, readerOf(ctx.db), repositories);
  if (moves.length === 0) return [];
  return ctx.db.record({ kind: "job", actor: IDENTITY_SYNC_ACTOR, source: MOVES_SOURCE, detail: { moved: moves } }, (facts) =>
    writeMoves(facts, moves),
  ).result;
}

/** The lineage, read cheaply when the default branch has not moved since the recorded lineage was worked out. */
function observeLineage(app: GitLibApp, read: FactReader, copy: LocalCopyKey, repoPath: string): LineageReport {
  const run = (command: readonly string[]) => app.system.runCommand(command);
  const recorded = copyLineages(read).get(copy);
  const prefer = recorded?.default_branch ?? null;
  const branch = resolveDefaultBranch(repoPath, run, { prefer });
  if (branch && branch !== "unexpected" && recorded && recorded.default_branch === branch.branch) {
    const seenTip = refsOf(read, copy).get(branch.branch)?.commit_sha;
    if (seenTip === branch.tip) {
      return {
        root: recorded.lineage_root,
        problem: null,
        shallow: false,
        defaultBranchRef: branch.ref,
        defaultBranch: branch.branch,
        tip: branch.tip,
        roots: JSON.parse(recorded.roots) as string[],
      };
    }
  }
  return inspectLineage(repoPath, run, { prefer });
}

async function observeRemotes(
  app: GitLibApp,
  forge: ForgeClient,
  repoPath: string,
  errors: string[],
): Promise<RemoteSeen[] | null> {
  const { remotes, error } = loadGitRemotes(repoPath, app.system);
  if (error) {
    errors.push("git could not list its remotes");
    return null;
  }
  const seen: RemoteSeen[] = [];
  for (const remote of remotes) {
    const ref = forgeRefOfRemote(remote, forge);
    if (!ref) {
      seen.push({ remote: remote.name, checked: false, forge: null });
      continue;
    }
    try {
      seen.push({ remote: remote.name, checked: true, forge: await forge.repository(ref) });
    } catch (caught) {
      errors.push(`${ref.provider} ${ref.slug}: ${message(caught)}`);
      seen.push({ remote: remote.name, checked: false, forge: null });
    }
  }
  return seen;
}

async function observe(ctx: IdentityContext, read: FactReader, copy: LocalCopyKey, path: string, movedFrom: string | null, record: RepoRecord | undefined): Promise<Observation> {
  const report: CopySyncReport = { copy, path, movedFrom, found: record !== undefined, problem: null, errors: [] };
  if (!record) return { report, lineage: null, refs: null, tagDates: new Map(), remotes: null, releases: [] };

  const lineage = observeLineage(ctx.app, read, copy, record.absolutePath);
  report.problem = lineage.problem;

  const tags = readTags(record.absolutePath, (command) => ctx.app.system.runCommand(command));
  const refs = tags === null ? null : new Map([...tags].map(([ref, tag]) => [ref, tag.commit]));
  const tagDates = new Map([...(tags ?? [])].flatMap(([ref, tag]) => (tag.date ? [[ref, tag.date] as const] : [])));
  if (refs && lineage.defaultBranch && lineage.tip) refs.set(lineage.defaultBranch, lineage.tip);
  if (tags === null) report.errors.push("git could not list its tags");

  let remotes: RemoteSeen[] | null = null;
  const releases: Observation["releases"] = [];
  if (ctx.forge) {
    remotes = await observeRemotes(ctx.app, ctx.forge, record.absolutePath, report.errors);
    const listed = new Set<string>();
    for (const name of releaseRemotes(lineage.defaultBranch)) {
      const repo = remotes?.find((remote) => remote.remote === name)?.forge ?? null;
      if (!repo || listed.has(forgeRepositoryKey(repo))) continue;
      listed.add(forgeRepositoryKey(repo));
      try {
        releases.push({ forgeCopy: forgeRepositoryKey(repo), list: await ctx.forge.releases(repo) });
      } catch (caught) {
        report.errors.push(`${repo.provider} ${repo.slug} releases: ${message(caught)}`);
      }
    }
  }
  return { report, lineage, refs, tagDates, remotes, releases };
}

function writeLineage(facts: FactWriter, read: FactReader, copy: string, lineage: { root: string; defaultBranch: string; roots: readonly string[] }) {
  const roots = JSON.stringify([...lineage.roots]);
  const current = copyLineages(read).get(copy);
  if (current && current.lineage_root === lineage.root && current.default_branch === lineage.defaultBranch && current.roots === roots) return;
  facts.insert("copy_lineages", { copy, lineage_root: lineage.root, default_branch: lineage.defaultBranch, roots });
}

/** When gitlib first recorded any ref of `copy`, gone or not: its first sync that read the refs. Null before that. */
function firstRefsSync(facts: FactWriter, copy: string): string | null {
  const row = facts.db
    .prepare(
      `SELECT MIN(recording.recorded_at) AS first FROM ref_observations observation
       JOIN recordings recording ON recording.id = observation.recording_id WHERE observation.copy = ?`,
    )
    .get(copy) as { first: string | null } | undefined;
  return row?.first ?? null;
}

/** An ISO time appsec can store, or null for a date it cannot read. */
function storableTime(date: string): string | null {
  try {
    return isoTime(date);
  } catch {
    return null;
  }
}

/**
 * Records refs that are new, point somewhere new, or went; a `tag_seen` release for each tag seen the first time;
 * and a `tag_date` release for each tag that was already there when gitlib first synced the copy (time model
 * decision 2). That first sync is the one that recorded the copy's first refs, so a tag gets `tag_date` when its
 * `tag_seen` time is that sync's. Copies first synced before `tag_date` existed get theirs on their next sync, from
 * the tags still in the clone. A tag date after the time gitlib first saw the tag (a wrong clock where it was made)
 * is not used: the tag cannot have shipped after gitlib saw it.
 */
function writeRefs(facts: FactWriter, read: FactReader, copy: string, refs: ReadonlyMap<string, string>, tagDates: ReadonlyMap<string, string>) {
  const firstSync = firstRefsSync(facts, copy) ?? facts.recording.recordedAt;
  const current = refsOf(read, copy);
  for (const [ref, commit] of refs) {
    if (current.get(ref)?.commit_sha !== commit) facts.insert("ref_observations", { copy, ref, commit_sha: commit, gone: 0 });
  }
  for (const [ref, row] of current) {
    if (!refs.has(ref)) facts.insert("ref_observations", { copy, ref, commit_sha: row.commit_sha, gone: 1 });
  }

  const rows = releaseRowsOf(read, copy);
  const seen = new Map(rows.filter((row) => row.source === "tag_seen").map((row) => [row.tag, row.shipped_at]));
  const dated = new Set(rows.filter((row) => row.source === "tag_date").map((row) => row.tag));
  for (const ref of refs.keys()) {
    if (!ref.startsWith("refs/tags/")) continue;
    const tag = ref.slice("refs/tags/".length);
    let seenAt = seen.get(tag);
    if (seenAt === undefined) {
      seenAt = facts.recording.recordedAt;
      facts.insert("releases", { copy, tag, source: "tag_seen", shipped_at: seenAt, approximate: 1, forge_release_id: null, retracted: 0 });
    }
    if (seenAt !== firstSync || dated.has(tag)) continue;
    const date = tagDates.get(ref);
    const shippedAt = date === undefined ? null : storableTime(date);
    if (shippedAt === null || shippedAt > seenAt) continue;
    facts.insert("releases", { copy, tag, source: "tag_date", shipped_at: shippedAt, approximate: 1, forge_release_id: null, retracted: 0 });
  }
}

function writeForgeCopy(facts: FactWriter, read: FactReader, repo: ForgeRepository): ForgeCopyKey {
  const copy = forgeRepositoryKey(repo);
  const current = forgeCopies(read).get(copy);
  if (!current || current.slug !== repo.slug || current.default_branch !== repo.defaultBranch || current.web_url !== repo.webUrl) {
    facts.insert("forge_copies", {
      copy,
      provider: repo.provider,
      host: repo.host,
      repo_id: repo.repoId,
      slug: repo.slug,
      default_branch: repo.defaultBranch,
      web_url: repo.webUrl,
    });
  }
  return copy;
}

function writeRemotes(facts: FactWriter, read: FactReader, copy: string, remotes: readonly RemoteSeen[]) {
  const linked = new Map(remotesOf(read, copy).map((row) => [row.remote, row.forge_copy]));
  const present = new Set(remotes.map((remote) => remote.remote));
  for (const remote of remotes) {
    if (!remote.checked) continue;
    const was = linked.get(remote.remote);
    if (remote.forge) {
      const forgeCopy = writeForgeCopy(facts, read, remote.forge);
      if (was !== forgeCopy) facts.insert("copy_remotes", { copy, remote: remote.remote, forge_copy: forgeCopy, unlinked: 0 });
    } else if (was) {
      // The forge says the repository it named is not there (or not visible to this token).
      facts.insert("copy_remotes", { copy, remote: remote.remote, forge_copy: was, unlinked: 1 });
    }
  }
  for (const [remote, forgeCopy] of linked) {
    if (!present.has(remote)) facts.insert("copy_remotes", { copy, remote, forge_copy: forgeCopy, unlinked: 1 });
  }
}

/**
 * The forge copy a remote names shares the clone's lineage when the clone's default branch is that remote's default
 * branch (found through `refs/remotes/<remote>/HEAD`) and the forge agrees which branch that is.
 */
function writeForgeLineage(facts: FactWriter, read: FactReader, lineage: LineageReport, remotes: readonly RemoteSeen[]) {
  const name = /^refs\/remotes\/([^/]+)\/HEAD$/.exec(lineage.defaultBranchRef ?? "")?.[1];
  const forge = remotes.find((remote) => remote.remote === name && remote.checked)?.forge;
  if (!name || !forge?.defaultBranch || !lineage.root) return;
  if (lineage.defaultBranch !== `refs/remotes/${name}/${forge.defaultBranch}`) return;
  writeLineage(facts, read, forgeRepositoryKey(forge), { root: lineage.root, defaultBranch: `refs/heads/${forge.defaultBranch}`, roots: lineage.roots });
}

/** Forge release times, on the forge copy: new, changed, and (when the list was complete) withdrawn. */
function writeForgeReleases(facts: FactWriter, read: FactReader, forgeCopy: ForgeCopyKey, list: ForgeReleaseList) {
  const current = new Map(releaseRowsOf(read, forgeCopy).filter((row) => row.source === "forge").map((row) => [row.tag, row]));
  const listed = new Set<string>();
  for (const release of list.releases) {
    if (listed.has(release.tag)) continue;
    listed.add(release.tag);
    const row = current.get(release.tag);
    if (row && row.shipped_at === release.shippedAt && row.forge_release_id === release.releaseId) continue;
    facts.insert("releases", {
      copy: forgeCopy,
      tag: release.tag,
      source: "forge",
      shipped_at: release.shippedAt,
      approximate: 0,
      forge_release_id: release.releaseId,
      retracted: 0,
    });
  }
  if (!list.complete) return;
  for (const [tag, row] of current) {
    if (listed.has(tag)) continue;
    facts.insert("releases", {
      copy: forgeCopy,
      tag,
      source: "forge",
      shipped_at: row.shipped_at,
      approximate: 0,
      forge_release_id: row.forge_release_id,
      retracted: 1,
    });
  }
}

function writeObservation(facts: FactWriter, observation: Observation) {
  const read = readerOf(facts.db);
  const { copy } = observation.report;
  const { lineage, refs, tagDates, remotes, releases } = observation;
  if (lineage?.root && lineage.defaultBranch) writeLineage(facts, read, copy, { root: lineage.root, defaultBranch: lineage.defaultBranch, roots: lineage.roots });
  if (refs) writeRefs(facts, read, copy, refs, tagDates);
  if (remotes) {
    writeRemotes(facts, read, copy, remotes);
    if (lineage) writeForgeLineage(facts, read, lineage, remotes);
  }
  for (const forge of releases) writeForgeReleases(facts, read, forge.forgeCopy, forge.list);
}

/**
 * One identity sync, recorded as a job: follows watched copies that moved, then, for each watched copy (or just
 * `copies`), records its lineage, its refs (default branch and tags), a `tag_seen` release for each new tag (and a `tag_date`
 * one for each tag already there at the copy's first sync) and,
 * with a forge client, the forge copies its remotes name and the release times of the ones `releaseRemotes` names. Facts are
 * written only where something changed; the job's recordings say when gitlib looked.
 *
 * Git and the forges are asked between the job's start and its end, outside any transaction; the facts are written
 * with the outcome, compared against the facts as they stand inside that transaction.
 */
export async function syncIdentities(
  ctx: IdentityContext,
  options: { copies?: readonly LocalCopyKey[]; trigger: SyncTrigger },
): Promise<SyncResult> {
  const repositories = ctx.app.loadRepositories();
  const start = ctx.db.start({ kind: "job", actor: IDENTITY_SYNC_ACTOR, source: SYNC_SOURCE, detail: { trigger: options.trigger } });
  try {
    const read = readerOf(ctx.db);
    const moves = planMoves(ctx.app, read, repositories);
    const movedTo = new Map(moves.map((move) => [move.copy, move]));
    const known = localCopies(read);
    const wanted = options.copies ? new Set<string>(options.copies) : null;
    const targets = [...watchedCopies(read).keys()].filter((copy): copy is LocalCopyKey => isLocalCopyKey(copy) && (!wanted || wanted.has(copy)));
    const byPath = new Map(repositories.map((repo) => [repo.relativePath, repo]));

    const places = targets
      .flatMap((copy) => {
        const move = movedTo.get(copy);
        const path = move?.to ?? known.get(copy)?.path;
        return path === undefined ? [] : [{ copy, path, movedFrom: move?.from ?? null }];
      })
      .sort((a, b) => a.path.localeCompare(b.path));
    const observations: Observation[] = [];
    for (const { copy, path, movedFrom } of places) {
      observations.push(await observe(ctx, read, copy, path, movedFrom, byPath.get(path)));
    }

    const reports = observations.map((observation) => observation.report);
    const errors = reports.flatMap((report) => report.errors.map((error) => `${report.path}: ${error}`));
    const outcome: RecordingOutcome = errors.length > 0 ? "partial" : "ok";
    const detail = {
      trigger: options.trigger,
      observed: reports.filter((report) => report.found).length,
      moved: moves,
      lost: reports.filter((report) => !report.found).map((report) => report.path),
      withoutLineage: reports.filter((report) => report.problem).map((report) => ({ path: report.path, problem: report.problem })),
      errors: errors.slice(0, 20),
    };
    const { recording } = ctx.db.finish(start, outcome, {
      detail,
      write: (facts) => {
        writeMoves(facts, moves);
        for (const observation of observations) writeObservation(facts, observation);
      },
    });
    return { recording, outcome, copies: reports };
  } catch (error) {
    try {
      ctx.db.finish(start, "failed", { detail: { trigger: options.trigger, error: message(error) } });
    } catch {
      // Appsec was switched off meanwhile, or appsec.db is unwritable: the start row with no outcome says it stopped.
    }
    throw error;
  }
}
