/**
 * Pure classification for the legacy cross-post backfill
 * (docs/plans/primary-share-model.md §2.5). No DB access: unit-testable.
 */

export interface LegacyPostRow {
  id: string;
  tribeId: string | null;
  authorId: string;
  title: string | null;
  content: string;
  ring: string | null;
  isEncrypted: boolean | null;
  isRemoved: boolean | null;
  originalPostId: string | null;
  pinnedToWall: boolean | null;
  kind: string | null;
  createdAt: Date | null;
}

export interface TribeFlags {
  isPublic: boolean;
  isNsfw: boolean;
}

export type LegacyClass =
  | { kind: 'skip'; reason: string }
  | { kind: 'garbage'; reason: string; sourceId: string }
  | { kind: 'convert'; sourceId: string; tribeId: string }
  | { kind: 'orphan'; reason: string };

export const LEGACY_COPY_TITLE = /^Shared: |^Shared Post$/;

/** Does this row look like a legacy cross-post copy (`sharePostToTribe` output)? */
export function isLegacyCopy(row: LegacyPostRow): boolean {
  if (row.kind === 'share') return false;            // already converted
  if (!row.originalPostId) return false;
  if (row.pinnedToWall) return false;                // encrypted-post wall clone
  if (!row.tribeId) return false;                    // journal/bond rings
  if (row.ring && row.ring !== 'tribes') return false;
  if (!row.title || !LEGACY_COPY_TITLE.test(row.title)) return false; // reposts are "Repost: ..."
  return true;
}

/**
 * Classifies one legacy copy against its source and both tribes.
 * `source` is null when the referenced original no longer exists.
 */
export function classifyLegacyCopy(
  copy: LegacyPostRow,
  source: LegacyPostRow | null,
  copyTribe: TribeFlags | null,
  sourceTribe: TribeFlags | null,
): LegacyClass {
  if (!isLegacyCopy(copy)) return { kind: 'skip', reason: 'not a legacy copy' };
  if (!source) return { kind: 'orphan', reason: 'source post no longer exists' };
  if (!copyTribe) return { kind: 'orphan', reason: 'target tribe no longer exists' };
  if (!sourceTribe || !source.tribeId) return { kind: 'orphan', reason: 'source tribe no longer exists' };
  if (source.tribeId === copy.tribeId) return { kind: 'skip', reason: 'copy lives in the source tribe (repost-like)' };
  if (source.kind === 'share') return { kind: 'orphan', reason: 'source is itself a share' };

  // Garbage: plaintext placeholder copies of encrypted posts, privacy or NSFW
  // leaks produced by the old copy path. These never rendered correctly.
  if (source.isEncrypted || copy.content === '🔒 Encrypted post') {
    return { kind: 'garbage', reason: 'copy of an encrypted post (plaintext placeholder)', sourceId: source.id };
  }
  if (!copyTribe.isPublic && sourceTribe.isPublic) {
    return { kind: 'garbage', reason: 'plaintext public post copied into a private tribe', sourceId: source.id };
  }
  if (!copyTribe.isPublic || !sourceTribe.isPublic) {
    return { kind: 'garbage', reason: 'plaintext copy involving a private tribe', sourceId: source.id };
  }
  if (sourceTribe.isNsfw !== copyTribe.isNsfw) {
    return { kind: 'garbage', reason: 'NSFW/non-NSFW mismatch between tribes', sourceId: source.id };
  }
  return { kind: 'convert', sourceId: source.id, tribeId: copy.tribeId! };
}

/**
 * Among several convertible copies of the same source in the same tribe,
 * keep the earliest and merge the rest into it.
 */
export function pickSurvivor<T extends { id: string; createdAt: Date | null }>(copies: T[]): { keep: T; merge: T[] } {
  const sorted = [...copies].sort((a, b) => {
    const ta = a.createdAt?.getTime() ?? 0;
    const tb = b.createdAt?.getTime() ?? 0;
    return ta - tb || a.id.localeCompare(b.id);
  });
  return { keep: sorted[0]!, merge: sorted.slice(1) };
}
