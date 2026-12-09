/**
 * @fileoverview Read-side hydration for the primary post + shares model.
 *
 * Every reader of `posts` rows that can contain shares (tribe feed, unified
 * feed, post detail, activity, mod queues) runs its rows through
 * `hydratePostRows()` and then `applyHydrationToTribePost()` per row. A share
 * row carries no content of its own; hydration swaps in the SOURCE's content,
 * media, encryption fields, author and counts, attaches attribution
 * (`sourceTribe`, `sharedBy*`), the viewer's DEK grants (`decryptVia`) and,
 * for sources, the tribes they were shared into (`sharedToTribes`).
 *
 * Tombstone rules (plan §3.2): a share renders as a scrubbed tombstone when
 * the share itself is removed, its source is missing/removed, the source
 * tribe is gone or has turned private for a plaintext share, or the viewer
 * blocks the source author.
 *
 * See docs/plans/primary-share-model.md.
 */
import { db } from '@/db';
import { posts, tribes, tribeMembers, users } from '@/db/schema';
import { and, eq, inArray } from 'drizzle-orm';
import type { TribePost, SourceTribeInfo, SharedToTribe, PostDekGrantInfo } from '@/lib/types';
import { rowToTribePost } from '@/lib/mappers/post-mapper';
import { getBlockedAuthorIds, getUserTribeIds } from './query-helpers';
import { getDekGrantsForViewer } from './post-dek-service';
import { SHARE_TOMBSTONE } from './post-share-service';

export type PostRow = typeof posts.$inferSelect;

export interface ShareHydration {
  sourceRow: PostRow | null;
  sourceTribe?: SourceTribeInfo;
  /** When set, the share must render as a tombstone with this reason. */
  tombstoneReason?: string;
  sourceAuthorLive?: { name: string; avatar: string | null; slug: string | null };
  sourceAuthorIsAlias: boolean;
}

export interface PostHydration {
  /** keyed by share row id */
  shares: Map<string, ShareHydration>;
  /** keyed by SOURCE id; only tribes the viewer belongs to */
  sharedTo: Map<string, SharedToTribe[]>;
  /** keyed by SOURCE id; only grants for tribes the viewer belongs to */
  decryptVia: Map<string, PostDekGrantInfo[]>;
}

/** The id that comments, vibes and mood tags are keyed on. */
export function canonicalPostId(row: { id: string; kind?: string | null; sourcePostId?: string | null }): string {
  return row.kind === 'share' && row.sourcePostId ? row.sourcePostId : row.id;
}

/** The author whose content is being shown (source author for shares). */
export function effectiveAuthorId(row: PostRow, h: PostHydration): string {
  if (row.kind === 'share') {
    return h.shares.get(row.id)?.sourceRow?.authorId ?? row.authorId;
  }
  return row.authorId;
}

const EMPTY: PostHydration = { shares: new Map(), sharedTo: new Map(), decryptVia: new Map() };

/**
 * Batch-loads everything needed to render the given rows for `viewerId`.
 */
export async function hydratePostRows(
  rows: PostRow[],
  viewerId?: string | null,
  options?: { includeSharedTo?: boolean },
): Promise<PostHydration> {
  if (rows.length === 0) return EMPTY;
  const includeSharedTo = options?.includeSharedTo ?? true;

  const shareRows = rows.filter(r => r.kind === 'share');
  const sourceIdsOfShares = [...new Set(shareRows.map(r => r.sourcePostId).filter(Boolean) as string[])];

  const [viewerTribeIds, blockedIds] = await Promise.all([
    getUserTribeIds(viewerId ?? undefined),
    getBlockedAuthorIds(viewerId ?? undefined),
  ]);
  const viewerTribeSet = new Set(viewerTribeIds);

  // ── Sources of shares ───────────────────────────────────────
  const sourceRows = sourceIdsOfShares.length > 0
    ? await db.select().from(posts).where(inArray(posts.id, sourceIdsOfShares))
    : [];
  const sourceById = new Map(sourceRows.map(r => [r.id, r]));

  const sourceTribeIds = [...new Set(sourceRows.map(r => r.tribeId).filter(Boolean) as string[])];
  const sourceTribeRows = sourceTribeIds.length > 0
    ? await db.select({
        id: tribes.id, name: tribes.name, slug: tribes.slug,
        isPublic: tribes.isPublic, isListed: tribes.isListed, isNsfw: tribes.isNsfw,
      }).from(tribes).where(inArray(tribes.id, sourceTribeIds))
    : [];
  const sourceTribeById = new Map(sourceTribeRows.map(t => [t.id, t]));

  // Live identity + alias detection for source authors (in their source tribe).
  const sourceAuthorIds = [...new Set(sourceRows.map(r => r.authorId))];
  const [authorRows, aliasRows] = await Promise.all([
    sourceAuthorIds.length > 0
      ? db.select({ id: users.id, name: users.name, avatar: users.avatar, slug: users.slug })
        .from(users).where(inArray(users.id, sourceAuthorIds))
      : Promise.resolve([]),
    sourceAuthorIds.length > 0 && sourceTribeIds.length > 0
      ? db.select({ tribeId: tribeMembers.tribeId, userId: tribeMembers.userId, joinedAsAlias: tribeMembers.joinedAsAlias })
        .from(tribeMembers)
        .where(and(inArray(tribeMembers.tribeId, sourceTribeIds), inArray(tribeMembers.userId, sourceAuthorIds)))
      : Promise.resolve([]),
  ]);
  const authorById = new Map(authorRows.map(a => [a.id, a]));
  const aliasByTribeUser = new Map(aliasRows.map(a => [`${a.tribeId}:${a.userId}`, a.joinedAsAlias]));

  const shares = new Map<string, ShareHydration>();
  for (const share of shareRows) {
    const source = share.sourcePostId ? sourceById.get(share.sourcePostId) ?? null : null;
    const hyd: ShareHydration = { sourceRow: source, sourceAuthorIsAlias: false };

    if (share.isRemoved) {
      hyd.tombstoneReason = share.removalReason ?? SHARE_TOMBSTONE.UNAVAILABLE;
    } else if (!source) {
      hyd.tombstoneReason = share.removalReason ?? SHARE_TOMBSTONE.SOURCE_GONE;
    } else if (source.isRemoved) {
      hyd.tombstoneReason = source.removalReason === SHARE_TOMBSTONE.AUTHOR_DELETED
        ? SHARE_TOMBSTONE.AUTHOR_DELETED
        : SHARE_TOMBSTONE.SOURCE_REMOVED;
    } else {
      const st = source.tribeId ? sourceTribeById.get(source.tribeId) : undefined;
      if (!st) {
        hyd.tombstoneReason = SHARE_TOMBSTONE.SOURCE_GONE;
      } else if (!source.isEncrypted && !(st.isPublic ?? true)) {
        // A plaintext share whose source tribe has since gone private.
        hyd.tombstoneReason = SHARE_TOMBSTONE.UNAVAILABLE;
      } else if (blockedIds.includes(source.authorId)) {
        hyd.tombstoneReason = SHARE_TOMBSTONE.UNAVAILABLE;
      } else {
        const viewerIsMember = viewerTribeSet.has(st.id);
        const mayLearnName = (st.isPublic ?? true) || (st.isListed ?? false) || viewerIsMember;
        hyd.sourceTribe = {
          id: st.id,
          name: mayLearnName ? st.name : undefined,
          slug: mayLearnName ? (st.slug ?? undefined) : undefined,
          isPublic: st.isPublic ?? true,
          isListed: st.isListed ?? false,
          isNsfw: st.isNsfw ?? false,
          viewerIsMember,
        };
        const live = authorById.get(source.authorId);
        const alias = source.tribeId ? aliasByTribeUser.get(`${source.tribeId}:${source.authorId}`) : null;
        hyd.sourceAuthorIsAlias = !!(alias && source.authorName === alias);
        hyd.sourceAuthorLive = live ? { name: live.name, avatar: live.avatar, slug: live.slug } : undefined;
      }
    }
    shares.set(share.id, hyd);
  }

  // ── "Also in" chips for sources + DEK grants ───────────────
  const canonicalIds = [...new Set(rows.map(r => canonicalPostId(r)))];

  const sharedTo = new Map<string, SharedToTribe[]>();
  if (includeSharedTo && viewerTribeIds.length > 0 && canonicalIds.length > 0) {
    const shareLinks = await db.select({
      shareId: posts.id,
      sourcePostId: posts.sourcePostId,
      tribeId: posts.tribeId,
      shareSlug: posts.slug,
      sharedById: posts.authorId,
      sharedByName: posts.authorName,
      sharedAt: posts.createdAt,
      tribeName: tribes.name,
      tribeSlug: tribes.slug,
    })
      .from(posts)
      .innerJoin(tribes, eq(posts.tribeId, tribes.id))
      .where(and(
        eq(posts.kind, 'share'),
        eq(posts.isRemoved, false),
        inArray(posts.sourcePostId, canonicalIds),
        inArray(posts.tribeId, viewerTribeIds),
      ));
    for (const l of shareLinks) {
      if (!l.sourcePostId || !l.tribeId) continue;
      const list = sharedTo.get(l.sourcePostId) ?? [];
      list.push({
        shareId: l.shareId,
        tribeId: l.tribeId,
        tribeName: l.tribeName,
        tribeSlug: l.tribeSlug ?? undefined,
        shareSlug: l.shareSlug ?? undefined,
        sharedById: l.sharedById,
        sharedByName: l.sharedByName,
        sharedAt: l.sharedAt ?? new Date(),
      });
      sharedTo.set(l.sourcePostId, list);
    }
  }

  const dekPostIds = new Set<string>();
  for (const r of rows) {
    if (r.kind !== 'share' && r.encryptionMode === 'post_dek') dekPostIds.add(r.id);
  }
  for (const s of sourceRows) {
    if (s.encryptionMode === 'post_dek') dekPostIds.add(s.id);
  }
  const decryptVia = await getDekGrantsForViewer([...dekPostIds], viewerId);

  return { shares, sharedTo, decryptVia };
}

/** Fields that must never leak from a tombstoned share. */
function scrubForTombstone(post: TribePost, reason: string): TribePost {
  return {
    ...post,
    content: '',
    title: undefined,
    imageUrl: undefined,
    imageUrls: undefined,
    imageAlt: undefined,
    dataAiHintImage: undefined,
    isEncrypted: false,
    ciphertextBase64: undefined,
    encryptionIv: undefined,
    titleCiphertextBase64: undefined,
    titleIv: undefined,
    linkUrl: undefined,
    linkTitle: undefined,
    linkDescription: undefined,
    linkImage: undefined,
    linkSiteName: undefined,
    vibes: 0,
    comments: 0,
    commentsData: undefined,
    recentVibes: undefined,
    vibeDetails: undefined,
    hasVibed: false,
    selectedVibe: null,
    isRemoved: true,
    removalReason: reason,
    tombstoneReason: reason,
    canBeReposted: false,
    decryptVia: undefined,
    sharedToTribes: undefined,
  };
}

/**
 * Applies hydration to one mapped post. `post` must be `rowToTribePost(row)`
 * (possibly with live sharer identity applied). Returns a new object.
 */
export function applyHydrationToTribePost(post: TribePost, row: PostRow, h: PostHydration): TribePost {
  if (row.kind !== 'share') {
    const out: TribePost = { ...post };
    const via = h.decryptVia.get(row.id);
    if (via && via.length > 0) out.decryptVia = via;
    const sharedTo = h.sharedTo.get(row.id);
    if (sharedTo && sharedTo.length > 0) out.sharedToTribes = sharedTo;
    return out;
  }

  const hyd = h.shares.get(row.id);
  if (!hyd || hyd.tombstoneReason || !hyd.sourceRow) {
    return scrubForTombstone(post, hyd?.tombstoneReason ?? SHARE_TOMBSTONE.SOURCE_GONE);
  }

  const source = hyd.sourceRow;
  const liveAvatar = hyd.sourceAuthorIsAlias ? undefined : hyd.sourceAuthorLive?.avatar;
  const liveName = hyd.sourceAuthorIsAlias ? null : (hyd.sourceAuthorLive?.name ?? null);
  const src = rowToTribePost(source, undefined, liveAvatar, hyd.sourceAuthorIsAlias, liveName);

  const sharedTo = h.sharedTo.get(source.id);
  const via = h.decryptVia.get(source.id);

  return {
    ...src,
    // Identity of THIS row in the target tribe
    id: row.id,
    kind: 'share',
    sourcePostId: source.id,
    slug: row.slug ?? undefined,
    slugEditedBy: undefined,
    tribeId: row.tribeId ?? undefined,
    timestamp: row.createdAt ?? new Date(),
    isPinned: row.isPinned ?? false,
    isRemoved: false,
    removalReason: undefined,
    tombstoneReason: undefined,
    canBeReposted: false,
    originalPostId: undefined,
    pinnedToWall: false,
    deletedAt: undefined,
    ring: 'tribes',
    moodTag: row.moodTag ?? src.moodTag,
    // Share attribution
    shareCaption: row.shareCaption ?? undefined,
    sharedById: post.sharedById ?? row.authorId,
    sharedByName: post.sharedByName ?? row.authorName,
    sharedByAvatar: post.sharedByAvatar ?? (row.authorAvatar ?? undefined),
    sharedAt: row.createdAt ?? undefined,
    sourceTribe: hyd.sourceTribe,
    sourceSlug: source.slug ?? undefined,
    authorSlug: hyd.sourceAuthorLive?.slug ?? undefined,
    encryptionMode: (source.encryptionMode as TribePost['encryptionMode']) ?? undefined,
    decryptVia: via && via.length > 0 ? via : undefined,
    sharedToTribes: sharedTo && sharedTo.length > 0 ? sharedTo : undefined,
  };
}
