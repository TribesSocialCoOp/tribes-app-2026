import { describe, it, expect } from 'vitest';
import { evaluateShareRule, type ShareRuleSource, type ShareRuleTarget } from '@/lib/services/post-share-service';

const base = (over: Partial<ShareRuleSource> = {}): ShareRuleSource => ({
  id: 'src', kind: 'post', authorId: 'alice', tribeId: 'A', ring: 'tribes',
  isRemoved: false, isEncrypted: false, encryptionMode: null, originalPostId: null, pinnedToWall: false,
  sourceTribe: { isPublic: true, isNsfw: false },
  ...over,
});
const pub = (id = 'B', nsfw = false): ShareRuleTarget => ({ id, isPublic: true, isNsfw: nsfw });
const priv = (id = 'C', nsfw = false): ShareRuleTarget => ({ id, isPublic: false, isNsfw: nsfw });

describe('evaluateShareRule (plan §2.3 rules table)', () => {
  it('plaintext public → public: ok, no DEK', () => {
    expect(evaluateShareRule(base(), pub(), 'bob')).toEqual({ ok: true, needsDek: false });
  });
  it('plaintext public → private: disallowed in v1 (Q-A)', () => {
    const v = evaluateShareRule(base(), priv(), 'bob');
    expect(v.ok).toBe(false);
    expect(v.reason).toMatch(/private tribes yet/);
  });
  it('private post_dek → private: ok, needs DEK, any member', () => {
    const src = base({ tribeId: 'C', isEncrypted: true, encryptionMode: 'post_dek', sourceTribe: { isPublic: false, isNsfw: false } });
    expect(evaluateShareRule(src, priv('D'), 'bob')).toEqual({ ok: true, needsDek: true });
  });
  it('private → public: never', () => {
    const src = base({ tribeId: 'C', isEncrypted: true, encryptionMode: 'post_dek', sourceTribe: { isPublic: false, isNsfw: false } });
    expect(evaluateShareRule(src, pub(), 'alice').ok).toBe(false);
  });
  it('legacy tribe_key private post: author only (Q-E)', () => {
    const src = base({ tribeId: 'C', isEncrypted: true, encryptionMode: 'tribe_key', sourceTribe: { isPublic: false, isNsfw: false } });
    expect(evaluateShareRule(src, priv('D'), 'bob').reason).toMatch(/Only the author/);
    expect(evaluateShareRule(src, priv('D'), 'alice')).toEqual({ ok: true, needsDek: true });
  });
  it('NSFW ↔ non-NSFW blocked both ways', () => {
    expect(evaluateShareRule(base({ sourceTribe: { isPublic: true, isNsfw: true } }), pub('B', false), 'bob').ok).toBe(false);
    expect(evaluateShareRule(base(), pub('B', true), 'bob').ok).toBe(false);
    expect(evaluateShareRule(base({ sourceTribe: { isPublic: true, isNsfw: true } }), pub('B', true), 'bob').ok).toBe(true);
  });
  it('same tribe, removed, repost, wall clone, bond rings, shares: not shareable', () => {
    expect(evaluateShareRule(base(), pub('A'), 'bob').ok).toBe(false);
    expect(evaluateShareRule(base({ isRemoved: true }), pub(), 'bob').ok).toBe(false);
    expect(evaluateShareRule(base({ originalPostId: 'x' }), pub(), 'bob').ok).toBe(false);
    expect(evaluateShareRule(base({ tribeId: null, pinnedToWall: true }), pub(), 'bob').ok).toBe(false);
    expect(evaluateShareRule(base({ ring: 'inner_circle' }), pub(), 'bob').ok).toBe(false);
    expect(evaluateShareRule(base({ kind: 'share' }), pub(), 'bob').ok).toBe(false);
    expect(evaluateShareRule(base({ sourceTribe: null }), pub(), 'bob').ok).toBe(false);
  });
});
