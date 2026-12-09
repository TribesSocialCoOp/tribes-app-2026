/**
 * Canonical de-duplication for unified feeds (docs/plans/primary-share-model.md §3.3).
 *
 * A post can reach the same viewer several times: as ring-post and mood-stream,
 * and once per tribe it was cross-posted to. Items are grouped by their
 * canonical id (`sourcePostId` for shares, `id` otherwise). The SOURCE wins
 * when the viewer can see it; otherwise the EARLIEST share wins. First-seen
 * order of each canonical group is preserved.
 */
export interface DedupableItem {
  id: string;
  kind?: string | null;
  sourcePostId?: string | null;
  timestamp: Date;
}

export function dedupeByCanonical<T extends DedupableItem>(items: T[]): T[] {
  const byCanonical = new Map<string, T>();
  const order: string[] = [];
  for (const item of items) {
    const key = item.sourcePostId ?? item.id;
    const existing = byCanonical.get(key);
    if (!existing) {
      byCanonical.set(key, item);
      order.push(key);
      continue;
    }
    const existingIsShare = existing.kind === 'share';
    const itemIsShare = item.kind === 'share';
    if (existingIsShare && (!itemIsShare || item.timestamp.getTime() < existing.timestamp.getTime())) {
      byCanonical.set(key, item);
    }
  }
  return order.map(k => byCanonical.get(k)!);
}
