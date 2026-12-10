'use client';

/**
 * Resolves the symmetric key that decrypts a tribe post's body, title, images
 * and comments, across both encryption modes:
 *
 *  - `post_dek`   (new, docs/plans/primary-share-model.md §2.3): the post was
 *                 encrypted with a random per-post DEK, which is wrapped under
 *                 each private tribe's group key in post_dek_grants. The server
 *                 hands the viewer only the grants for tribes they belong to
 *                 (`decryptVia`); any one of them unwraps the DEK.
 *  - `tribe_key`  (legacy): the post was encrypted directly with its home
 *                 tribe's group key.
 *
 * The resolved key is cached per CANONICAL post id so a share row and its
 * source, the comment cards and every image share one unwrap.
 */

import type { PostDekGrantInfo, PostEncryptionMode, Ring } from '@/lib/types';

export interface PostKeyContext {
  id: string;
  sourcePostId?: string | null;
  encryptionMode?: PostEncryptionMode | string | null;
  tribeId?: string | null;
  ring?: Ring | null;
  decryptVia?: PostDekGrantInfo[] | null;
}

const dekCache = new Map<string, CryptoKey>();

export function canonicalKeyId(ctx: PostKeyContext): string {
  return ctx.sourcePostId ?? ctx.id;
}

/** Drop a cached key (after an edit that re-keyed the post, or on logout). */
export function forgetPostContentKey(postId: string): void {
  dekCache.delete(postId);
}

export function cachePostContentKey(postId: string, key: CryptoKey): void {
  dekCache.set(postId, key);
}

/**
 * Returns the content key for a tribe post, or null when no cached tribe key
 * can produce it (keys still syncing, or the viewer is in none of the granted
 * tribes). Callers fall back to post_key_grants for bond rings.
 */
export async function resolvePostContentKey(ctx: PostKeyContext, userId: string | undefined | null): Promise<CryptoKey | null> {
  if (!userId) return null;
  const cacheId = canonicalKeyId(ctx);
  const cached = dekCache.get(cacheId);
  if (cached) return cached;

  const { getTribeKey } = await import('@/lib/crypto/key-store');

  if (ctx.encryptionMode === 'post_dek') {
    const grants = ctx.decryptVia ?? [];
    const { unwrapPostKey } = await import('@/lib/crypto/post-encryption');
    for (const grant of grants) {
      try {
        const tribeKey = await getTribeKey(userId, grant.tribeId);
        if (!tribeKey) continue;
        const dek = await unwrapPostKey(grant.wrappedKey, grant.wrapIv, tribeKey.key);
        dekCache.set(cacheId, dek);
        return dek;
      } catch (err) {
        // Wrong key version (tribe rotated since the grant was written): try the next tribe.
        console.warn(`[post-content-key] DEK unwrap failed for tribe ${grant.tribeId}:`, err);
      }
    }
    return null;
  }

  // Legacy direct tribe-key encryption (and shares of such posts, which only
  // ever target... nothing: legacy posts cannot be shared without an upgrade).
  const tribeId = ctx.tribeId;
  if (tribeId && (ctx.ring ?? 'tribes') === 'tribes') {
    const tribeKey = await getTribeKey(userId, tribeId);
    if (tribeKey) {
      dekCache.set(cacheId, tribeKey.key);
      return tribeKey.key;
    }
  }
  return null;
}

/** Generates a fresh per-post DEK (extractable so it can be wrapped). */
export async function generatePostDek(): Promise<CryptoKey> {
  return crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
}

/**
 * Wraps a DEK under a tribe group key. Same primitive as post_key_grants
 * (AES-GCM over the raw key bytes) so `unwrapPostKey` reads it back.
 */
export async function wrapDekForTribe(dek: CryptoKey, tribeKey: CryptoKey): Promise<{ wrappedKey: string; wrapIv: string }> {
  const { toBase64 } = await import('@/lib/crypto/encoding');
  const raw = await crypto.subtle.exportKey('raw', dek);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const wrapped = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, tribeKey, raw);
  return { wrappedKey: toBase64(wrapped), wrapIv: toBase64(iv.buffer) };
}

/**
 * Produces one wrapped-DEK grant per tribe, or throws naming the first tribe
 * whose group key is not on this device.
 */
export async function wrapDekForTribes(
  dek: CryptoKey,
  tribeIds: string[],
  userId: string,
): Promise<Array<{ tribeId: string; tribeKeyVersion: number; wrappedKey: string; wrapIv: string }>> {
  const { getTribeKey } = await import('@/lib/crypto/key-store');
  const out: Array<{ tribeId: string; tribeKeyVersion: number; wrappedKey: string; wrapIv: string }> = [];
  for (const tribeId of tribeIds) {
    const tribeKey = await getTribeKey(userId, tribeId);
    if (!tribeKey) {
      const err = new Error('MISSING_TRIBE_KEY');
      (err as Error & { tribeId?: string }).tribeId = tribeId;
      throw err;
    }
    const { wrappedKey, wrapIv } = await wrapDekForTribe(dek, tribeKey.key);
    out.push({ tribeId, tribeKeyVersion: tribeKey.version, wrappedKey, wrapIv });
  }
  return out;
}

/**
 * Encrypts a comment (or any short text) for a post. Uses the post's content
 * key in both modes: the DEK for post_dek posts, the tribe key for legacy ones.
 */
export async function encryptForPost(
  text: string,
  ctx: PostKeyContext,
  userId: string | undefined | null,
): Promise<{ ciphertextBase64: string; iv: string }> {
  const key = await resolvePostContentKey(ctx, userId);
  if (!key) {
    throw new Error('Encryption keys have not synced yet. Please wait a moment and try again.');
  }
  const { reEncryptPost } = await import('@/lib/crypto/post-encryption');
  return reEncryptPost(text, key);
}

/** Decrypts a comment (or title/body) with the post's content key. */
export async function decryptForPost(
  ciphertextBase64: string,
  iv: string,
  ctx: PostKeyContext,
  userId: string | undefined | null,
): Promise<string | null> {
  const key = await resolvePostContentKey(ctx, userId);
  if (!key) return null;
  const { fromBase64 } = await import('@/lib/crypto/encoding');
  const { decryptWithPostKey } = await import('@/lib/crypto/post-encryption');
  return decryptWithPostKey(fromBase64(ciphertextBase64), iv, key);
}

/** Builds the key context for a TribePost / CommunicationItem-shaped object. */
export function postKeyContext(p: {
  id: string;
  kind?: string | null;
  sourcePostId?: string | null;
  encryptionMode?: PostEncryptionMode | string | null;
  tribeId?: string | null;
  ring?: Ring | null;
  decryptVia?: PostDekGrantInfo[] | null;
  sourceTribe?: { id: string } | null;
}, fallbackTribeId?: string | null): PostKeyContext {
  return {
    id: p.id,
    sourcePostId: p.sourcePostId ?? null,
    encryptionMode: p.encryptionMode ?? null,
    // A share of a legacy tribe_key post would need the SOURCE tribe's key.
    tribeId: (p.kind === 'share' ? p.sourceTribe?.id : null) ?? p.tribeId ?? fallbackTribeId ?? null,
    ring: p.ring ?? 'tribes',
    decryptVia: p.decryptVia ?? null,
  };
}
