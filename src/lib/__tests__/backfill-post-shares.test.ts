import { describe, it, expect } from 'vitest';
import { classifyLegacyCopy, isLegacyCopy, pickSurvivor, type LegacyPostRow } from '@/db/backfill-post-shares-classify';

const row = (over: Partial<LegacyPostRow>): LegacyPostRow => ({
  id: 'copy', tribeId: 'B', authorId: 'alice', title: 'Shared: Hello', content: 'hello', ring: 'tribes',
  isEncrypted: false, isRemoved: false, originalPostId: 'src', pinnedToWall: false, kind: 'post', createdAt: new Date('2026-01-01'),
  ...over,
});
const src = (over: Partial<LegacyPostRow> = {}): LegacyPostRow => row({ id: 'src', tribeId: 'A', title: 'Hello', originalPostId: null, ...over });
const PUB = { isPublic: true, isNsfw: false };
const PRIV = { isPublic: false, isNsfw: false };
const NSFW = { isPublic: true, isNsfw: true };

describe('isLegacyCopy', () => {
  it('matches sharePostToTribe output only', () => {
    expect(isLegacyCopy(row({}))).toBe(true);
    expect(isLegacyCopy(row({ title: 'Shared Post' }))).toBe(true);
    expect(isLegacyCopy(row({ title: 'Repost: Hello' }))).toBe(false);
    expect(isLegacyCopy(row({ pinnedToWall: true, tribeId: null }))).toBe(false);
    expect(isLegacyCopy(row({ kind: 'share' }))).toBe(false);
    expect(isLegacyCopy(row({ originalPostId: null }))).toBe(false);
    expect(isLegacyCopy(row({ ring: 'journal' }))).toBe(false);
  });
});

describe('classifyLegacyCopy (plan §2.5)', () => {
  it('plaintext public → public converts', () => {
    expect(classifyLegacyCopy(row({}), src(), PUB, PUB)).toEqual({ kind: 'convert', sourceId: 'src', tribeId: 'B' });
  });
  it('placeholder copy of an encrypted source is garbage', () => {
    expect(classifyLegacyCopy(row({ content: '🔒 Encrypted post' }), src({ isEncrypted: true, tribeId: 'C' }), PRIV, PRIV).kind).toBe('garbage');
  });
  it('public plaintext copied into a private tribe is garbage', () => {
    expect(classifyLegacyCopy(row({ tribeId: 'C' }), src(), PRIV, PUB).kind).toBe('garbage');
  });
  it('NSFW mismatch is garbage', () => {
    expect(classifyLegacyCopy(row({}), src({ tribeId: 'E' }), PUB, NSFW).kind).toBe('garbage');
  });
  it('missing source or tribe is an orphan', () => {
    expect(classifyLegacyCopy(row({}), null, PUB, PUB).kind).toBe('orphan');
    expect(classifyLegacyCopy(row({}), src(), null, PUB).kind).toBe('orphan');
    expect(classifyLegacyCopy(row({}), src(), PUB, null).kind).toBe('orphan');
  });
  it('copy in the source tribe is skipped', () => {
    expect(classifyLegacyCopy(row({ tribeId: 'A' }), src(), PUB, PUB).kind).toBe('skip');
  });
});

describe('pickSurvivor', () => {
  it('keeps the earliest copy and merges the rest', () => {
    const { keep, merge } = pickSurvivor([
      { id: 'late', createdAt: new Date('2026-01-03') },
      { id: 'early', createdAt: new Date('2026-01-01') },
      { id: 'mid', createdAt: new Date('2026-01-02') },
    ]);
    expect(keep.id).toBe('early');
    expect(merge.map(m => m.id)).toEqual(['mid', 'late']);
  });
});
