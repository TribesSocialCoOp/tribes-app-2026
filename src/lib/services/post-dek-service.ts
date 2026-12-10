/**
 * @fileoverview Per-tribe wrapped DEK grants for posts with
 * encryption_mode = 'post_dek'.
 *
 * A post_dek post is encrypted ONCE with a random per-post key (DEK). The DEK
 * is wrapped under the group key of every private tribe the post lives in
 * (its home tribe + every tribe it was shared into) and stored here. The
 * server never sees the DEK or any tribe key; it only stores and hands out
 * wrapped blobs to members of the matching tribe.
 *
 * See docs/plans/primary-share-model.md §2.2-2.3.
 */
import { db } from '@/db';
import { postDekGrants, tribeKeys, tribeMembers } from '@/db/schema';
import { and, eq, inArray } from 'drizzle-orm';
import type { PostDekGrantInfo, PostDekGrantInput } from '@/lib/types';

type Executor = Pick<typeof db, 'select' | 'insert' | 'delete'>;

/**
 * Stores wrapped DEKs for `postId` (ALWAYS the source post id).
 * Each grant must be wrapped under the tribe's CURRENT active key version,
 * otherwise fresh members (who only hold the active key) could never read it.
 * Idempotent per (post, tribe): a duplicate is ignored.
 */
export async function insertDekGrants(
  postId: string,
  grants: PostDekGrantInput[],
  grantedBy: string,
  executor: Executor = db,
): Promise<void> {
  if (grants.length === 0) return;

  const tribeIds = [...new Set(grants.map(g => g.tribeId))];
  const activeKeys = await executor.select({
    id: tribeKeys.id,
    tribeId: tribeKeys.tribeId,
    keyVersion: tribeKeys.keyVersion,
  }).from(tribeKeys)
    .where(and(inArray(tribeKeys.tribeId, tribeIds), eq(tribeKeys.isActive, true)));
  const activeByTribe = new Map(activeKeys.map(k => [k.tribeId, k]));

  const values = grants.map(g => {
    const active = activeByTribe.get(g.tribeId);
    if (!active) {
      throw new Error('That tribe has no active encryption key yet. Please sync keys and try again.');
    }
    if (active.keyVersion !== g.tribeKeyVersion) {
      throw new Error('Your encryption key for that tribe is out of date. Please sync keys and try again.');
    }
    if (!g.wrappedKey || !g.wrapIv) {
      throw new Error('Invalid encryption grant.');
    }
    return {
      id: `pdg-${postId}-${g.tribeId}`,
      postId,
      tribeId: g.tribeId,
      tribeKeyId: active.id,
      wrappedKey: g.wrappedKey,
      wrapIv: g.wrapIv,
      grantedBy,
      createdAt: new Date(),
    };
  });

  await executor.insert(postDekGrants).values(values).onConflictDoNothing();
}

/**
 * Returns, for each post id, the wrapped DEKs for tribes the VIEWER belongs to.
 * A viewer never receives a grant for a tribe they are not a member of.
 */
export async function getDekGrantsForViewer(
  postIds: string[],
  viewerId?: string | null,
): Promise<Map<string, PostDekGrantInfo[]>> {
  const result = new Map<string, PostDekGrantInfo[]>();
  const ids = [...new Set(postIds.filter(Boolean))];
  if (!viewerId || ids.length === 0) return result;

  const rows = await db.select({
    postId: postDekGrants.postId,
    tribeId: postDekGrants.tribeId,
    tribeKeyId: postDekGrants.tribeKeyId,
    tribeKeyVersion: tribeKeys.keyVersion,
    wrappedKey: postDekGrants.wrappedKey,
    wrapIv: postDekGrants.wrapIv,
  })
    .from(postDekGrants)
    .innerJoin(tribeKeys, eq(postDekGrants.tribeKeyId, tribeKeys.id))
    .innerJoin(tribeMembers, and(
      eq(tribeMembers.tribeId, postDekGrants.tribeId),
      eq(tribeMembers.userId, viewerId),
    ))
    .where(inArray(postDekGrants.postId, ids));

  for (const r of rows) {
    const list = result.get(r.postId) ?? [];
    list.push({
      tribeId: r.tribeId,
      tribeKeyId: r.tribeKeyId,
      tribeKeyVersion: r.tribeKeyVersion,
      wrappedKey: r.wrappedKey,
      wrapIv: r.wrapIv,
    });
    result.set(r.postId, list);
  }
  return result;
}

/** Tribe ids that already hold a DEK grant for this post. */
export async function getDekGrantTribeIds(postId: string): Promise<string[]> {
  const rows = await db.select({ tribeId: postDekGrants.tribeId })
    .from(postDekGrants).where(eq(postDekGrants.postId, postId));
  return rows.map(r => r.tribeId);
}

export async function deleteDekGrantsForPost(postId: string, executor: Executor = db): Promise<void> {
  await executor.delete(postDekGrants).where(eq(postDekGrants.postId, postId));
}

export async function deleteDekGrantForTribe(postId: string, tribeId: string, executor: Executor = db): Promise<void> {
  await executor.delete(postDekGrants)
    .where(and(eq(postDekGrants.postId, postId), eq(postDekGrants.tribeId, tribeId)));
}
