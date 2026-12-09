/**
 * @fileoverview Primary post + shares: rules, creation, retraction, tombstones.
 *
 * A SHARE is a `posts` row with kind='share' and sourcePostId pointing at the
 * SOURCE post. The share owns only its id, target tribe, sharer identity,
 * slug, timestamp, caption and tombstone state. Everything else (content,
 * media, ciphertext, counts, comments, vibes) lives on the source and is
 * joined in at read time by post-hydration.ts.
 *
 * See docs/plans/primary-share-model.md.
 */
import { db } from '@/db';
import { posts, tribes, tribeMembers, users, userAliases } from '@/db/schema';
import { and, eq, inArray } from 'drizzle-orm';
import type { TribePost, PostDekGrantInput } from '@/lib/types';
import { rowToTribePost } from '@/lib/mappers/post-mapper';
import { resolveDisplayIdentity } from './query-helpers';
import { insertDekGrants, getDekGrantTribeIds } from './post-dek-service';

type PostRow = typeof posts.$inferSelect;
type Executor = Pick<typeof db, 'select' | 'insert' | 'update' | 'delete'>;

/** Canonical tombstone reasons shown on share cards. */
export const SHARE_TOMBSTONE = {
  AUTHOR_DELETED: 'Deleted by the author',
  SOURCE_REMOVED: 'The original post was removed by moderators',
  SOURCE_GONE: 'The original post is no longer available',
  UNAVAILABLE: 'This shared post is no longer available',
  TRIBE_DELETED: "The original post's tribe was deleted",
} as const;

// ============================================================
// RULES (pure, unit-testable)
// ============================================================

export interface ShareRuleSource {
  id: string;
  kind: string | null;
  authorId: string;
  tribeId: string | null;
  ring: string | null;
  isRemoved: boolean | null;
  isEncrypted: boolean | null;
  encryptionMode: string | null;
  originalPostId: string | null;
  pinnedToWall: boolean | null;
  sourceTribe: { isPublic: boolean; isNsfw: boolean } | null;
}

export interface ShareRuleTarget {
  id: string;
  isPublic: boolean;
  isNsfw: boolean;
}

export interface ShareRuleVerdict {
  ok: boolean;
  /** Human-readable reason when !ok (safe to show in the UI). */
  reason?: string;
  /** True when the target is private and a wrapped DEK must accompany the share. */
  needsDek: boolean;
}

/**
 * The share rules table (plan §2.3). Pure function of the source, the
 * target tribe and the sharer; membership checks are done by the caller.
 */
export function evaluateShareRule(
  source: ShareRuleSource,
  target: ShareRuleTarget,
  sharerId: string,
): ShareRuleVerdict {
  const no = (reason: string): ShareRuleVerdict => ({ ok: false, reason, needsDek: false });

  if (source.kind === 'share') return no('Shares must be resolved to their source post first.');
  if (source.isRemoved) return no('This post has been removed and cannot be shared.');
  if (!source.tribeId || source.ring !== 'tribes') return no('Only tribe posts can be shared.');
  if (source.pinnedToWall && !source.tribeId) return no('Wall posts cannot be shared.');
  if (source.originalPostId) return no('Reposts cannot be shared.');
  if (!source.sourceTribe) return no('The original tribe is no longer available.');
  if (target.id === source.tribeId) return no('This post is already in that tribe.');
  if (source.sourceTribe.isNsfw && !target.isNsfw) {
    return no('Posts from 18+ tribes can only be shared to other 18+ tribes.');
  }
  if (!source.sourceTribe.isNsfw && target.isNsfw) {
    return no('Posts from everyday tribes cannot be shared into 18+ tribes.');
  }

  const sourceIsPrivate = !source.sourceTribe.isPublic || !!source.isEncrypted;
  if (sourceIsPrivate) {
    if (target.isPublic) return no('Private posts can only be shared to private tribes.');
    if (source.encryptionMode !== 'post_dek') {
      // Legacy tribe_key post: only the author can re-key it (plan §2.3, Q-E).
      if (source.authorId !== sharerId) return no('Only the author can share this older post.');
      return { ok: true, needsDek: true };
    }
    return { ok: true, needsDek: true };
  }

  // Plaintext source in a public tribe (Q-A default: no public -> private in v1).
  if (!target.isPublic) return no('Public posts cannot be shared into private tribes yet.');
  return { ok: true, needsDek: false };
}

// ============================================================
// LOOKUPS
// ============================================================

/**
 * Resolves a post id (which may be a share) to its canonical source id.
 * Comments, vibes, mood promotions and wall pins always target the source.
 * Throws when a share has lost its source (tombstone).
 */
export async function resolveCanonicalPostId(postId: string, executor: Executor = db): Promise<string> {
  const [row] = await executor.select({ kind: posts.kind, sourcePostId: posts.sourcePostId, isRemoved: posts.isRemoved })
    .from(posts).where(eq(posts.id, postId)).limit(1);
  if (!row) throw new Error('Post not found.');
  if (row.kind !== 'share') return postId;
  if (!row.sourcePostId || row.isRemoved) throw new Error('This shared post is no longer available.');
  return row.sourcePostId;
}

/** Non-tombstoned shares of a source post. */
export async function listSharesOfSource(sourceId: string, executor: Executor = db): Promise<PostRow[]> {
  return executor.select().from(posts)
    .where(and(eq(posts.kind, 'share'), eq(posts.sourcePostId, sourceId)));
}

/**
 * Marks every share of `sourceId` as a tombstone. MUST run before any hard
 * delete of a source: the FK is ON DELETE SET NULL and the posts_share_shape
 * CHECK only allows a source-less share when it is already removed.
 */
export async function tombstoneSharesOf(
  sourceId: string,
  reason: string,
  executor: Executor = db,
): Promise<number> {
  const res = await executor.update(posts).set({
    isRemoved: true,
    removalReason: reason,
    canBeReposted: false,
  }).where(and(eq(posts.kind, 'share'), eq(posts.sourcePostId, sourceId)))
    .returning({ id: posts.id });
  return res.length;
}

/** Tombstones shares of every source in `sourceIds` (tribe/account deletion). */
export async function tombstoneSharesOfMany(
  sourceIds: string[],
  reason: string,
  executor: Executor = db,
): Promise<number> {
  if (sourceIds.length === 0) return 0;
  const res = await executor.update(posts).set({
    isRemoved: true,
    removalReason: reason,
    canBeReposted: false,
  }).where(and(eq(posts.kind, 'share'), inArray(posts.sourcePostId, sourceIds)))
    .returning({ id: posts.id });
  return res.length;
}

// ============================================================
// CREATE / DELETE
// ============================================================

export interface CreateShareInput {
  sourcePostId: string;
  targetTribeId: string;
  sharerId: string;
  /** 'main_profile' (default) or one of the sharer's alias names. */
  persona?: string;
  caption?: string;
  /** Wrapped DEK for the target tribe; required when the rule says needsDek and no grant exists yet. */
  dekGrant?: PostDekGrantInput;
  /** Fire push/email/ws for the target tribe (default true). */
  notify?: boolean;
  /** Users already notified about this post (dedupe across cross-post fan-out). */
  excludeNotifyUserIds?: Iterable<string>;
}

export interface CreateShareResult {
  share: TribePost;
  created: boolean;
  notifiedUserIds: string[];
}

/**
 * Creates (or returns the existing) share of `sourcePostId` into `targetTribeId`.
 * Enforces membership, the rules table and DEK requirements server-side.
 */
export async function createShare(input: CreateShareInput): Promise<CreateShareResult> {
  const { sharerId, targetTribeId } = input;

  // 1. Resolve the source (a share resolves to its source).
  let [source] = await db.select().from(posts).where(eq(posts.id, input.sourcePostId)).limit(1);
  if (!source) throw new Error('Source post not found.');
  if (source.kind === 'share') {
    if (!source.sourcePostId) throw new Error('This shared post is no longer available.');
    [source] = await db.select().from(posts).where(eq(posts.id, source.sourcePostId)).limit(1);
    if (!source) throw new Error('Source post not found.');
  }

  // 2. Tribes.
  const tribeIds = [targetTribeId, ...(source.tribeId ? [source.tribeId] : [])];
  const tribeRows = await db.select({
    id: tribes.id, name: tribes.name, slug: tribes.slug,
    isPublic: tribes.isPublic, isNsfw: tribes.isNsfw,
  }).from(tribes).where(inArray(tribes.id, tribeIds));
  const target = tribeRows.find(t => t.id === targetTribeId);
  const sourceTribe = source.tribeId ? tribeRows.find(t => t.id === source.tribeId) : undefined;
  if (!target) throw new Error('Target tribe not found.');

  // 3. Membership: sharer must be in the target tribe, and in the source tribe
  //    unless they are the author.
  const memberships = await db.select({ tribeId: tribeMembers.tribeId })
    .from(tribeMembers)
    .where(and(eq(tribeMembers.userId, sharerId), inArray(tribeMembers.tribeId, tribeIds)));
  const memberOf = new Set(memberships.map(m => m.tribeId));
  if (!memberOf.has(targetTribeId)) {
    throw new Error('You must be a member of this tribe to share a post there.');
  }
  if (source.tribeId && source.authorId !== sharerId && !memberOf.has(source.tribeId)) {
    throw new Error('You can only share posts from tribes you belong to.');
  }

  // 4. Rules.
  const verdict = evaluateShareRule(
    {
      id: source.id, kind: source.kind, authorId: source.authorId, tribeId: source.tribeId,
      ring: source.ring, isRemoved: source.isRemoved, isEncrypted: source.isEncrypted,
      encryptionMode: source.encryptionMode, originalPostId: source.originalPostId,
      pinnedToWall: source.pinnedToWall,
      sourceTribe: sourceTribe ? { isPublic: sourceTribe.isPublic ?? true, isNsfw: sourceTribe.isNsfw ?? false } : null,
    },
    { id: target.id, isPublic: target.isPublic ?? true, isNsfw: target.isNsfw ?? false },
    sharerId,
  );
  if (!verdict.ok) throw new Error(verdict.reason ?? 'This post cannot be shared there.');

  // 5. Existing share → idempotent.
  const [existing] = await db.select().from(posts)
    .where(and(eq(posts.kind, 'share'), eq(posts.sourcePostId, source.id), eq(posts.tribeId, targetTribeId)))
    .limit(1);
  if (existing) {
    if (existing.isRemoved) {
      throw new Error('This post was removed from that tribe by its moderators.');
    }
    return { share: rowToTribePost(existing), created: false, notifiedUserIds: [] };
  }

  // 6. DEK grant for private targets.
  if (verdict.needsDek) {
    if (source.encryptionMode !== 'post_dek') {
      throw new Error('This post must be upgraded to shareable encryption by its author before it can be shared.');
    }
    const granted = new Set(await getDekGrantTribeIds(source.id));
    if (!granted.has(targetTribeId)) {
      if (!input.dekGrant || input.dekGrant.tribeId !== targetTribeId) {
        throw new Error('Missing encryption grant for the target tribe.');
      }
      await insertDekGrants(source.id, [input.dekGrant], sharerId);
    }
  }

  // 7. Sharer identity in the target tribe.
  const [sharer] = await db.select({ name: users.name, avatar: users.avatar }).from(users)
    .where(eq(users.id, sharerId)).limit(1);
  let displayName = sharer?.name ?? 'Unknown User';
  let displayAvatar: string | null = sharer?.avatar ?? null;
  if (input.persona && input.persona !== 'main_profile') {
    const [alias] = await db.select({ alias: userAliases.alias, avatar: userAliases.avatar })
      .from(userAliases)
      .where(and(eq(userAliases.userId, sharerId), eq(userAliases.alias, input.persona)))
      .limit(1);
    if (!alias) throw new Error('That persona is not one of your aliases.');
    displayName = alias.alias;
    displayAvatar = alias.avatar ?? null;
  } else {
    const resolved = await resolveDisplayIdentity(sharerId, targetTribeId, displayName, displayAvatar);
    displayName = resolved.name;
    displayAvatar = resolved.avatar;
  }

  // 8. Slug (tribe-scoped). Never derive from encrypted content.
  const id = crypto.randomUUID();
  let slug: string | null = null;
  if (!source.isEncrypted) {
    const { generateUniquePostSlug } = await import('@/lib/slugify');
    slug = await generateUniquePostSlug(source.title || source.content.substring(0, 60), targetTribeId);
  } else {
    slug = `shared-post-${id.substring(0, 8)}`;
  }

  const caption = (input.caption ?? '').trim();
  await db.insert(posts).values({
    id,
    kind: 'share',
    sourcePostId: source.id,
    tribeId: targetTribeId,
    authorId: sharerId,
    authorName: displayName,
    authorAvatar: displayAvatar,
    authorAvatarFallback: displayName.substring(0, 2).toUpperCase() || '??',
    slug,
    title: null,
    content: '',
    // Captions are plaintext; only allowed for plaintext sources.
    shareCaption: !source.isEncrypted && caption ? caption.slice(0, 500) : null,
    vibeCount: 0,
    commentCount: 0,
    isRemoved: false,
    canBeReposted: false,
    ring: 'tribes',
    moodTag: source.moodTag,
    encryptionMode: null,
    createdAt: new Date(),
  });

  const [created] = await db.select().from(posts).where(eq(posts.id, id)).limit(1);
  const share = rowToTribePost(created!);

  // 9. Notify the target tribe (deduped against users already notified).
  let notifiedUserIds: string[] = [];
  if (input.notify !== false) {
    try {
      const { notifyTribePost } = await import('./realtime-dispatch');
      notifiedUserIds = await notifyTribePost(
        targetTribeId, sharerId, displayName, target.name, id, !!source.isEncrypted,
        { excludeUserIds: input.excludeNotifyUserIds, isShare: true, sourceTribeName: sourceTribe?.name },
      );
    } catch { /* best-effort */ }
  }

  // Keep the sharer's tribe bond warm (same side effect as posting).
  import('./bond-service').then(({ touchBondOnActivity, strengthenBondConnection }) => {
    touchBondOnActivity(sharerId, targetTribeId, 'tribe');
    strengthenBondConnection(sharerId, targetTribeId, 1);
  }).catch(() => {});

  return { share, created: true, notifiedUserIds };
}

/**
 * Retracts a share. Allowed for the sharer, the SOURCE author, and speakers
 * of the target tribe (plan Q8). Hard-deletes the share row; nothing of value
 * lives on it. Moderators who want a visible tombstone use removePost instead.
 */
export async function deleteShare(shareId: string, actorId: string): Promise<{ sourcePostId: string | null; tribeId: string | null }> {
  const [share] = await db.select().from(posts).where(eq(posts.id, shareId)).limit(1);
  if (!share || share.kind !== 'share') throw new Error('Share not found.');

  let allowed = share.authorId === actorId;
  if (!allowed && share.sourcePostId) {
    const [source] = await db.select({ authorId: posts.authorId }).from(posts)
      .where(eq(posts.id, share.sourcePostId)).limit(1);
    allowed = !!source && source.authorId === actorId;
  }
  if (!allowed && share.tribeId) {
    const { isTribeSpeakerOrAbove } = await import('./tribe-auth');
    allowed = await isTribeSpeakerOrAbove(actorId, share.tribeId);
  }
  if (!allowed) throw new Error('You cannot remove this share.');

  await db.delete(posts).where(eq(posts.id, shareId));
  return { sourcePostId: share.sourcePostId, tribeId: share.tribeId };
}

/**
 * After a plaintext source is edited, regenerate each live share's tribe-scoped
 * slug from the new title/content and leave a redirect for the old one.
 */
export async function refreshShareSlugs(sourceId: string, text: string): Promise<void> {
  const shares = await db.select({ id: posts.id, tribeId: posts.tribeId, slug: posts.slug, isRemoved: posts.isRemoved })
    .from(posts)
    .where(and(eq(posts.kind, 'share'), eq(posts.sourcePostId, sourceId)));
  if (shares.length === 0) return;
  const { generateUniquePostSlug, createPostSlugRedirect } = await import('@/lib/slugify');
  for (const share of shares) {
    if (share.isRemoved || !share.tribeId) continue;
    const newSlug = await generateUniquePostSlug(text, share.tribeId);
    if (!newSlug || newSlug === share.slug) continue;
    if (share.slug) {
      await createPostSlugRedirect(share.slug, share.id, share.tribeId);
    }
    await db.update(posts).set({ slug: newSlug }).where(eq(posts.id, share.id));
  }
}

// ============================================================
// SHARE DIALOG SUPPORT
// ============================================================

export interface ShareTargetOption {
  tribeId: string;
  name: string;
  slug: string | null;
  isPublic: boolean;
  isNsfw: boolean;
  /** Already shared there (share id) — the dialog shows it checked with "Remove". */
  existingShareId: string | null;
  /** Can the sharer retract that existing share? */
  canRemove: boolean;
  eligible: boolean;
  reason?: string;
  needsDek: boolean;
}

export interface ShareOptions {
  sourcePostId: string;
  sourceTribeId: string | null;
  encryptionMode: string | null;
  isEncrypted: boolean;
  isAuthor: boolean;
  targets: ShareTargetOption[];
}

/**
 * What the share dialog needs: every tribe the user belongs to, with the rule
 * verdict for this post and any existing share.
 */
export async function getShareOptions(postId: string, userId: string): Promise<ShareOptions> {
  const sourceId = await resolveCanonicalPostId(postId);
  const [source] = await db.select().from(posts).where(eq(posts.id, sourceId)).limit(1);
  if (!source) throw new Error('Post not found.');

  const memberRows = await db.select({ tribeId: tribeMembers.tribeId })
    .from(tribeMembers).where(eq(tribeMembers.userId, userId));
  const myTribeIds = memberRows.map(r => r.tribeId);
  const lookupIds = [...new Set([...myTribeIds, ...(source.tribeId ? [source.tribeId] : [])])];
  const tribeRows = lookupIds.length > 0
    ? await db.select({ id: tribes.id, name: tribes.name, slug: tribes.slug, isPublic: tribes.isPublic, isNsfw: tribes.isNsfw })
      .from(tribes).where(inArray(tribes.id, lookupIds))
    : [];
  const sourceTribe = source.tribeId ? tribeRows.find(t => t.id === source.tribeId) : undefined;

  const existingShares = await listSharesOfSource(sourceId);
  const existingByTribe = new Map(existingShares.map(s => [s.tribeId!, s]));

  const ruleSource: ShareRuleSource = {
    id: source.id, kind: source.kind, authorId: source.authorId, tribeId: source.tribeId,
    ring: source.ring, isRemoved: source.isRemoved, isEncrypted: source.isEncrypted,
    encryptionMode: source.encryptionMode, originalPostId: source.originalPostId,
    pinnedToWall: source.pinnedToWall,
    sourceTribe: sourceTribe ? { isPublic: sourceTribe.isPublic ?? true, isNsfw: sourceTribe.isNsfw ?? false } : null,
  };

  const { getUserTribeRoles } = await import('./query-helpers');
  const roles = await getUserTribeRoles(userId);
  const isAuthor = source.authorId === userId;

  const targets: ShareTargetOption[] = tribeRows
    .filter(t => myTribeIds.includes(t.id) && t.id !== source.tribeId)
    .map(t => {
      const verdict = evaluateShareRule(ruleSource, { id: t.id, isPublic: t.isPublic ?? true, isNsfw: t.isNsfw ?? false }, userId);
      const existing = existingByTribe.get(t.id);
      const role = roles[t.id];
      const canRemove = !!existing && !existing.isRemoved && (
        existing.authorId === userId || isAuthor || role === 'founder' || role === 'speaker' || role === 'admin'
      );
      return {
        tribeId: t.id,
        name: t.name,
        slug: t.slug ?? null,
        isPublic: t.isPublic ?? true,
        isNsfw: t.isNsfw ?? false,
        existingShareId: existing && !existing.isRemoved ? existing.id : null,
        canRemove,
        eligible: verdict.ok,
        reason: verdict.reason,
        needsDek: verdict.needsDek,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  return {
    sourcePostId: source.id,
    sourceTribeId: source.tribeId,
    encryptionMode: source.encryptionMode,
    isEncrypted: !!source.isEncrypted,
    isAuthor,
    targets,
  };
}
