/**
 * Backfill: legacy cross-post COPIES → SHARE rows (primary post + shares).
 * docs/plans/primary-share-model.md §2.5
 *
 *   npx tsx src/db/backfill-post-shares.ts --dry-run   # classify + report only
 *   npx tsx src/db/backfill-post-shares.ts             # apply
 *
 * Per source: one transaction. Idempotent: a second run finds 0 candidates.
 * Requires migration 0018 (kind/source_post_id/...) to be applied. The 0019
 * unique index on (source_post_id, tribe_id) is satisfied because duplicate
 * copies are merged into the earliest one before conversion.
 */
import * as dotenv from 'dotenv';
dotenv.config({ path: '.env.local' });

import { Pool, type PoolClient } from 'pg';
import {
  classifyLegacyCopy, isLegacyCopy, pickSurvivor,
  type LegacyPostRow, type TribeFlags,
} from './backfill-post-shares-classify';

const DRY_RUN = process.argv.includes('--dry-run');
const QUIET = process.argv.includes('--quiet');

function log(...args: unknown[]) { if (!QUIET) console.log(...args); }

interface Summary {
  candidates: number;
  converted: number;
  merged: number;
  garbage: number;
  orphans: number;
  skipped: number;
  commentsMoved: number;
  vibesMoved: number;
  vibesDropped: number;
  moodTagsMoved: number;
  sourcesRecounted: number;
  garbageIds: string[];
  orphanIds: string[];
}

function rowFrom(r: Record<string, unknown>): LegacyPostRow {
  return {
    id: r.id as string,
    tribeId: (r.tribe_id as string | null) ?? null,
    authorId: r.author_id as string,
    title: (r.title as string | null) ?? null,
    content: (r.content as string) ?? '',
    ring: (r.ring as string | null) ?? null,
    isEncrypted: (r.is_encrypted as boolean | null) ?? false,
    isRemoved: (r.is_removed as boolean | null) ?? false,
    originalPostId: (r.original_post_id as string | null) ?? null,
    pinnedToWall: (r.pinned_to_wall as boolean | null) ?? false,
    kind: (r.kind as string | null) ?? 'post',
    createdAt: r.created_at ? new Date(r.created_at as string) : null,
  };
}

async function loadRow(c: PoolClient, id: string): Promise<LegacyPostRow | null> {
  const r = await c.query(`SELECT * FROM posts WHERE id = $1`, [id]);
  return r.rows[0] ? rowFrom(r.rows[0]) : null;
}

async function loadTribe(c: PoolClient, id: string | null): Promise<TribeFlags | null> {
  if (!id) return null;
  const r = await c.query(`SELECT is_public, is_nsfw FROM tribes WHERE id = $1`, [id]);
  if (!r.rows[0]) return null;
  return { isPublic: r.rows[0].is_public ?? true, isNsfw: r.rows[0].is_nsfw ?? false };
}

/** Hard-delete a post row and everything hanging off it (legacy garbage / merged duplicates). */
async function hardDeletePost(c: PoolClient, id: string) {
  await c.query(`DELETE FROM vibes WHERE target_type='comment' AND target_id IN (SELECT id FROM comments WHERE post_id=$1)`, [id]);
  await c.query(`DELETE FROM vibes WHERE target_type='post' AND target_id=$1`, [id]);
  await c.query(`DELETE FROM comments WHERE post_id=$1`, [id]);
  await c.query(`DELETE FROM post_mood_tags WHERE post_id=$1`, [id]);
  await c.query(`DELETE FROM reports WHERE post_id=$1`, [id]);
  await c.query(`DELETE FROM post_slug_redirects WHERE post_id=$1`, [id]);
  await c.query(`DELETE FROM posts WHERE id=$1`, [id]);
}

/** Move the copy's thread, reactions and mood tags onto the source. */
async function mergeInto(c: PoolClient, copyId: string, sourceId: string, s: Summary) {
  const cm = await c.query(`UPDATE comments SET post_id=$2 WHERE post_id=$1`, [copyId, sourceId]);
  s.commentsMoved += cm.rowCount ?? 0;
  // Vibes: a user who already reacted to the source keeps that reaction; the copy's duplicate is dropped.
  const dropped = await c.query(
    `DELETE FROM vibes v USING vibes w
       WHERE v.target_type='post' AND v.target_id=$1
         AND w.target_type='post' AND w.target_id=$2 AND w.user_id=v.user_id`,
    [copyId, sourceId],
  );
  s.vibesDropped += dropped.rowCount ?? 0;
  const mv = await c.query(`UPDATE vibes SET target_id=$2 WHERE target_type='post' AND target_id=$1`, [copyId, sourceId]);
  s.vibesMoved += mv.rowCount ?? 0;
  const mt = await c.query(
    `INSERT INTO post_mood_tags (post_id, mood_slug, promoted_by, promoted_at)
       SELECT $2, mood_slug, promoted_by, promoted_at FROM post_mood_tags WHERE post_id=$1
       ON CONFLICT DO NOTHING`,
    [copyId, sourceId],
  );
  s.moodTagsMoved += mt.rowCount ?? 0;
  await c.query(`DELETE FROM post_mood_tags WHERE post_id=$1`, [copyId]);
}

async function recount(c: PoolClient, sourceId: string) {
  await c.query(
    `UPDATE posts SET
       comment_count = (SELECT count(*) FROM comments WHERE post_id=$1),
       vibe_count    = (SELECT count(*) FROM vibes WHERE target_type='post' AND target_id=$1)
     WHERE id=$1`,
    [sourceId],
  );
}

export async function runBackfill(pool: Pool, dryRun: boolean): Promise<Summary> {
  const s: Summary = {
    candidates: 0, converted: 0, merged: 0, garbage: 0, orphans: 0, skipped: 0,
    commentsMoved: 0, vibesMoved: 0, vibesDropped: 0, moodTagsMoved: 0, sourcesRecounted: 0,
    garbageIds: [], orphanIds: [],
  };
  const c = await pool.connect();
  try {
    const cols = await c.query(`SELECT 1 FROM information_schema.columns WHERE table_name='posts' AND column_name='source_post_id'`);
    if (cols.rowCount === 0) throw new Error('Migration 0018 (posts.source_post_id) is not applied. Run drizzle-kit migrate first.');

    const cand = await c.query(
      `SELECT * FROM posts
        WHERE original_post_id IS NOT NULL
          AND kind <> 'share'
          AND COALESCE(pinned_to_wall, false) = false
          AND tribe_id IS NOT NULL
          AND (ring IS NULL OR ring = 'tribes')
          AND (title LIKE 'Shared: %' OR title = 'Shared Post')
        ORDER BY original_post_id, created_at, id`,
    );
    const copies = cand.rows.map(rowFrom).filter(isLegacyCopy);
    s.candidates = copies.length;
    log(`[backfill-post-shares] ${dryRun ? 'DRY RUN — ' : ''}${copies.length} legacy copy candidate(s)`);

    // Group by source
    const bySource = new Map<string, LegacyPostRow[]>();
    for (const copy of copies) {
      const list = bySource.get(copy.originalPostId!) ?? [];
      list.push(copy);
      bySource.set(copy.originalPostId!, list);
    }

    for (const [sourceId, group] of bySource) {
      const source = await loadRow(c, sourceId);
      const sourceTribe = await loadTribe(c, source?.tribeId ?? null);

      // Classify every copy, then bucket the convertible ones by target tribe.
      const convertByTribe = new Map<string, LegacyPostRow[]>();
      const plan: Array<{ copy: LegacyPostRow; cls: ReturnType<typeof classifyLegacyCopy> }> = [];
      for (const copy of group) {
        const copyTribe = await loadTribe(c, copy.tribeId);
        const cls = classifyLegacyCopy(copy, source, copyTribe, sourceTribe);
        plan.push({ copy, cls });
        if (cls.kind === 'convert') {
          const list = convertByTribe.get(cls.tribeId) ?? [];
          list.push(copy);
          convertByTribe.set(cls.tribeId, list);
        }
      }

      if (!dryRun) await c.query('BEGIN');
      try {
        for (const { copy, cls } of plan) {
          if (cls.kind === 'skip') { s.skipped++; log(`  skip    ${copy.id}: ${cls.reason}`); continue; }
          if (cls.kind === 'garbage') {
            s.garbage++; s.garbageIds.push(copy.id);
            log(`  garbage ${copy.id} (tribe ${copy.tribeId}): ${cls.reason}`);
            if (!dryRun) await hardDeletePost(c, copy.id);
            continue;
          }
          if (cls.kind === 'orphan') {
            s.orphans++; s.orphanIds.push(copy.id);
            log(`  orphan  ${copy.id} (tribe ${copy.tribeId}): ${cls.reason} → hard delete`);
            if (!dryRun) await hardDeletePost(c, copy.id);
            continue;
          }
        }

        for (const [tribeId, tribeCopies] of convertByTribe) {
          const { keep, merge } = pickSurvivor(tribeCopies);
          for (const dup of merge) {
            s.merged++;
            log(`  merge   ${dup.id} → ${keep.id} (duplicate copy in tribe ${tribeId})`);
            if (!dryRun) { await mergeInto(c, dup.id, sourceId, s); await hardDeletePost(c, dup.id); }
          }
          s.converted++;
          log(`  convert ${keep.id} → share of ${sourceId} in tribe ${tribeId}`);
          if (!dryRun) {
            await mergeInto(c, keep.id, sourceId, s);
            await c.query(
              `UPDATE posts SET
                 kind='share', source_post_id=$2, original_post_id=NULL,
                 content='', title=NULL, image_url=NULL, image_urls=NULL, image_alt=NULL, data_ai_hint_image=NULL,
                 link_url=NULL, link_title=NULL, link_description=NULL, link_image=NULL, link_site_name=NULL,
                 can_be_reposted=false, vibe_count=0, comment_count=0, encryption_mode=NULL
               WHERE id=$1`,
              [keep.id, sourceId],
            );
          }
        }

        if (!dryRun && source && convertByTribe.size > 0) {
          await recount(c, sourceId);
          s.sourcesRecounted++;
        }
        if (!dryRun) await c.query('COMMIT');
      } catch (err) {
        if (!dryRun) await c.query('ROLLBACK');
        throw err;
      }
    }
  } finally {
    c.release();
  }
  return s;
}

async function main() {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const s = await runBackfill(pool, DRY_RUN);
    console.log(JSON.stringify({ dryRun: DRY_RUN, ...s }, null, 2));
    console.log(DRY_RUN ? '[backfill-post-shares] dry run complete (no writes)' : '[backfill-post-shares] complete');
  } finally {
    await pool.end();
  }
}

// Run only when executed directly (not when imported by tests)
const invokedDirectly = process.argv[1]?.endsWith('backfill-post-shares.ts');
if (invokedDirectly) {
  main().catch(err => { console.error('[backfill-post-shares] FAILED:', err); process.exit(1); });
}
