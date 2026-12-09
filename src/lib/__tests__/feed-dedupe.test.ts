import { describe, it, expect } from 'vitest';
import { dedupeByCanonical } from '@/lib/services/feed-dedupe';

const d = (s: string) => new Date(s);

describe('dedupeByCanonical (plan §3.3)', () => {
  it('keeps distinct posts and preserves first-seen order', () => {
    const out = dedupeByCanonical([
      { id: 'a', kind: 'post', timestamp: d('2026-01-02') },
      { id: 'b', kind: 'post', timestamp: d('2026-01-01') },
    ]);
    expect(out.map(i => i.id)).toEqual(['a', 'b']);
  });
  it('prefers the source over its shares regardless of order', () => {
    const out = dedupeByCanonical([
      { id: 's1', kind: 'share', sourcePostId: 'src', timestamp: d('2026-01-03') },
      { id: 'src', kind: 'post', timestamp: d('2026-01-01') },
      { id: 's2', kind: 'share', sourcePostId: 'src', timestamp: d('2026-01-02') },
    ]);
    expect(out.map(i => i.id)).toEqual(['src']);
  });
  it('with no visible source, keeps the earliest share', () => {
    const out = dedupeByCanonical([
      { id: 's1', kind: 'share', sourcePostId: 'src', timestamp: d('2026-01-03') },
      { id: 's2', kind: 'share', sourcePostId: 'src', timestamp: d('2026-01-02') },
    ]);
    expect(out.map(i => i.id)).toEqual(['s2']);
  });
  it('collapses the same row seen twice (ring-post + mood-stream)', () => {
    const out = dedupeByCanonical([
      { id: 'x', kind: 'post', timestamp: d('2026-01-01') },
      { id: 'x', kind: 'post', timestamp: d('2026-01-01') },
    ]);
    expect(out).toHaveLength(1);
  });
});
