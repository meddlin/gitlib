import type { Actor, AppsecDatabase } from "../db/database.js";
import type { AsOfQuery } from "../db/facts.js";
import { isoTime } from "../db/time.js";
import { releaseRemotes } from "./forge.js";
import type { LocalCopyKey } from "./keys.js";
import { copyLineages, readerOf, refsOf, releaseRowsOf, remotesOf, type ReleaseRow } from "./read.js";
import { RELEASE_SOURCES, type ReleaseSource } from "./schema.js";
import { AppsecWatchError, resolveWatchedCopy } from "./watch.js";
import type { IdentityContext } from "./sync.js";

/** A release of a watched copy and its ship time, from the best source there is (time model decision 2). */
export interface ReleaseView {
  tag: string;
  /** The commit the tag pointed at when gitlib last looked; null if the tag is gone from the clone. */
  commit: string | null;
  shippedAt: string;
  source: ReleaseSource;
  /**
   * True for `tag_date` (the date the tag or its commit carries, for a tag already there when gitlib first synced the
   * copy) and `tag_seen` (when gitlib first saw the tag): neither is when it shipped.
   */
  approximate: boolean;
  /** GitHub's release ID, when the ship time came from a GitHub release. */
  forgeReleaseId: number | null;
}

/**
 * The releases of a local copy as gitlib believed at `asOf` (default: now). They are the tags gitlib has seen in the
 * clone (or set a ship time for); each one's ship time comes from, in order: a time set by hand, the release on the
 * forge repository of the remote whose default branch is scanned (else origin's; see `releaseRemotes`), the tag's own
 * date for a tag already there when gitlib first synced the copy (approximate), and when gitlib first saw the tag
 * (approximate). Precedence is by source (`RELEASE_SOURCES` order), so forge data that arrives after the tag was seen
 * still wins. Newest ship time first.
 */
export function listReleases(db: AppsecDatabase, copy: LocalCopyKey, options: { asOf?: AsOfQuery["asOf"] } = {}): ReleaseView[] {
  const read = readerOf(db);
  const own = releaseRowsOf(read, copy, options.asOf);
  const links = remotesOf(read, copy, options.asOf);
  const forgeCopies = releaseRemotes(copyLineages(read, options.asOf).get(copy)?.default_branch).flatMap((name) => {
    const link = links.find((row) => row.remote === name)?.forge_copy;
    return link ? [link] : [];
  });
  // Per tag, the first forge (in `releaseRemotes` order) that has a release for it.
  const forge = forgeCopies.reverse().flatMap((forgeCopy) => releaseRowsOf(read, forgeCopy, options.asOf).filter((row) => row.source === "forge"));
  const refs = refsOf(read, copy, options.asOf);

  const byTag = new Map<string, Map<ReleaseSource, ReleaseRow>>();
  for (const row of own) {
    if (row.source === "forge") continue;
    byTag.set(row.tag, (byTag.get(row.tag) ?? new Map()).set(row.source, row));
  }
  for (const row of forge) byTag.get(row.tag)?.set("forge", row);

  return [...byTag.entries()]
    .map(([tag, sources]): ReleaseView => {
      const best = RELEASE_SOURCES.map((source) => sources.get(source)).find((row) => row !== undefined)!;
      return {
        tag,
        commit: refs.get(`refs/tags/${tag}`)?.commit_sha ?? null,
        shippedAt: best.shipped_at,
        source: best.source,
        approximate: best.approximate === 1,
        forgeReleaseId: best.forge_release_id,
      };
    })
    .sort((a, b) => b.shippedAt.localeCompare(a.shippedAt) || a.tag.localeCompare(b.tag));
}

/**
 * Sets (or with `null`, clears) a release's ship time by hand. It takes precedence over the forge's time and the tag's
 * date or the time gitlib saw it. The tag must be one gitlib has seen in the watched clone. Returns the release as it now reads.
 */
export function setShipTime(
  ctx: IdentityContext,
  selector: string,
  tag: string,
  shippedAt: Date | string | null,
  options: { actor: Actor },
): ReleaseView | null {
  const copy = resolveWatchedCopy(ctx, selector);
  const time = shippedAt === null ? null : isoTime(shippedAt);
  ctx.db.record({ kind: "user", actor: options.actor, source: "release ship time", detail: { tag, cleared: time === null } }, (facts) => {
    const rows = releaseRowsOf(readerOf(facts.db), copy);
    if (!rows.some((row) => row.tag === tag && row.source === "tag_seen")) {
      throw new AppsecWatchError(`gitlib has not seen tag ${tag} in that repo. Sync it first, or check the tag's name.`);
    }
    const manual = rows.find((row) => row.tag === tag && row.source === "manual");
    if (time === null) {
      if (manual) facts.insert("releases", { copy, tag, source: "manual", shipped_at: manual.shipped_at, approximate: 0, forge_release_id: null, retracted: 1 });
      return;
    }
    if (manual?.shipped_at === time) return;
    facts.insert("releases", { copy, tag, source: "manual", shipped_at: time, approximate: 0, forge_release_id: null, retracted: 0 });
  });
  return listReleases(ctx.db, copy).find((release) => release.tag === tag) ?? null;
}
