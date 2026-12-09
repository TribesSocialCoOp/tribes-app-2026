'use client';

/**
 * Hook for decrypting encrypted posts in the feed.
 * Phase 3: Ring-level E2E encryption.
 *
 * Fetches key grants for encrypted posts, then uses the appropriate
 * bond shared secret to unwrap the post key and decrypt content.
 */

import { useState, useEffect, useCallback, useRef } from 'react';
import type { CommunicationItem } from '@/lib/types';
import { useUser } from '@/hooks/use-user';

interface DecryptionCache {
  [postId: string]: string; // postId → decrypted plaintext
}

/**
 * Given a list of feed items, returns a map of decrypted content
 * for encrypted posts, using cached results when available.
 */
export function usePostDecryption(items: CommunicationItem[]) {
  const [decryptedContent, setDecryptedContent] = useState<DecryptionCache>({});
  const [decryptedTitles, setDecryptedTitles] = useState<DecryptionCache>({});
  const [isDecrypting, setIsDecrypting] = useState(false);
  const cacheRef = useRef<DecryptionCache>({});
  const titleCacheRef = useRef<DecryptionCache>({});
  const pendingRef = useRef<Set<string>>(new Set());
  const { user } = useUser();

  const decryptItems = useCallback(async (encryptedItems: CommunicationItem[]) => {
    // Filter to items that need decryption and aren't already cached/pending
    const needsDecryption = encryptedItems.filter(
      item => item.isEncrypted
        && item.ciphertextBase64
        && item.encryptionIv
        && !cacheRef.current[item.id]
        && !pendingRef.current.has(item.id)
    );

    if (needsDecryption.length === 0) return;

    // Mark as pending
    for (const item of needsDecryption) {
      pendingRef.current.add(item.id);
    }

    setIsDecrypting(true);

    try {
      const { isKeyStoreAvailable } = await import('@/lib/crypto');

      if (!isKeyStoreAvailable()) {
        console.warn('[usePostDecryption] IndexedDB not available, cannot decrypt');
        return;
      }

      const newDecrypted: DecryptionCache = {};
      // Titles are encrypted with the same per-post key as the body (own IV).
      const newDecryptedTitles: DecryptionCache = {};

      // Split into journal posts (personal key) vs ring posts (key grants)
      const journalItems = needsDecryption.filter(item => item.ring === 'journal');
      const ringItems = needsDecryption.filter(item => item.ring !== 'journal');

      // ── Journal decryption: personal key, no grants ──────────
      if (journalItems.length > 0) {
        try {
          const { getOrCreateJournalKey, decryptJournalEntry } = await import('@/lib/crypto/journal-encryption');
          const journalKey = await getOrCreateJournalKey();

          for (const item of journalItems) {
            try {
              const plaintext = await decryptJournalEntry(
                item.ciphertextBase64!,
                item.encryptionIv!,
                journalKey,
              );
              newDecrypted[item.id] = plaintext;
              if (item.titleCiphertextBase64 && item.titleIv) {
                newDecryptedTitles[item.id] = await decryptJournalEntry(item.titleCiphertextBase64, item.titleIv, journalKey);
              }
            } catch (err) {
              console.error(`[usePostDecryption] Journal decrypt failed for ${item.id}:`, err);
              newDecrypted[item.id] = '🔒 Journal key missing (Sync keys in settings)';
            }
          }
        } catch (err) {
          console.error('[usePostDecryption] Journal key not available:', err);
          for (const item of journalItems) {
            newDecrypted[item.id] = '🔒 Journal key missing (Sync keys in settings)';
          }
        }
      }

      // ── Ring decryption: tribe group key OR key grants ───────
      if (ringItems.length > 0) {
        // Separate tribe-key items from grant-based items
        const dekItems = ringItems.filter(item => item.encryptionMode === 'post_dek');
        const tribeItems = ringItems.filter(item => item.encryptionMode !== 'post_dek' && item.ring === 'tribes' && item.tribeId);
        const grantItems = ringItems.filter(item => item.encryptionMode !== 'post_dek' && !(item.ring === 'tribes' && item.tribeId));

        // ── Per-post DEK (post_dek): unwrap via any of the viewer's granted tribes ──
        // This is what lets a share in tribe B decrypt a post that lives in tribe A.
        if (dekItems.length > 0) {
          const { resolvePostContentKey } = await import('@/lib/crypto/post-content-key');
          const { decryptWithPostKey } = await import('@/lib/crypto/post-encryption');
          const { fromBase64 } = await import('@/lib/crypto/encoding');
          for (const item of dekItems) {
            try {
              const dek = await resolvePostContentKey({
                id: item.id,
                sourcePostId: item.sourcePostId,
                encryptionMode: item.encryptionMode,
                tribeId: item.tribeId,
                ring: item.ring,
                decryptVia: item.decryptVia,
              }, user?.id);
              if (!dek) {
                newDecrypted[item.id] = '🔒 Waiting for encryption keys to sync';
                continue;
              }
              newDecrypted[item.id] = await decryptWithPostKey(fromBase64(item.ciphertextBase64!), item.encryptionIv!, dek);
              if (item.titleCiphertextBase64 && item.titleIv) {
                newDecryptedTitles[item.id] = await decryptWithPostKey(fromBase64(item.titleCiphertextBase64), item.titleIv, dek);
              }
            } catch (err) {
              console.error(`[usePostDecryption] DEK decrypt failed for ${item.id}:`, err);
              newDecrypted[item.id] = '🔒 Decryption failed';
            }
          }
        }

        // ── Tribe group key decryption (O(1) — no per-recipient grants) ──
        if (tribeItems.length > 0) {
          const { getTribeKey } = await import('@/lib/crypto/key-store');
          const { decryptWithTribeKey } = await import('@/lib/crypto/tribe-encryption');

          for (const item of tribeItems) {
            try {
              const cachedTribeKey = user?.id ? await getTribeKey(user.id, item.tribeId!) : null;
              if (cachedTribeKey) {
                const { fromBase64 } = await import('@/lib/crypto/encoding');
              const ciphertextBuffer = fromBase64(item.ciphertextBase64!);

                const plaintext = await decryptWithTribeKey(
                  ciphertextBuffer,
                  item.encryptionIv!,
                  cachedTribeKey.key,
                );
                newDecrypted[item.id] = plaintext;
                if (item.titleCiphertextBase64 && item.titleIv) {
                  newDecryptedTitles[item.id] = await decryptWithTribeKey(fromBase64(item.titleCiphertextBase64), item.titleIv, cachedTribeKey.key);
                }
              } else {
                // No tribe key — fall through to grant-based decryption
                grantItems.push(item);
              }
            } catch (err) {
              console.error(`[usePostDecryption] Tribe key decrypt failed for ${item.id}:`, err);
              // Tribe key failed — try grant-based fallback
              grantItems.push(item);
            }
          }
        }

        // ── Grant-based decryption (pairwise sender key model) ──
        if (grantItems.length > 0) {
          const { getPostKeyGrants } = await import('@/lib/actions/content-actions');
          const grantPostIds = grantItems.map(item => item.id);
          const grants = await getPostKeyGrants(grantPostIds);

          for (const item of grantItems) {
            const grant = grants[item.id];
            if (!grant) {
              newDecrypted[item.id] = '🔒 You don\'t have access to this encrypted post';
              continue;
            }

            try {
              const { fromBase64 } = await import('@/lib/crypto/encoding');
              const { decryptWithPostKey } = await import('@/lib/crypto/post-encryption');
              const ciphertextBuffer = fromBase64(item.ciphertextBase64!);

              // Unwrap the per-post key once, then decrypt body + title with it
              let postKey: CryptoKey;
              if (!grant.bondId) {
                // Self-grant: wrapped with the author's personal journal key
                const { getOrCreateJournalKey } = await import('@/lib/crypto/journal-encryption');
                const { unwrapPostKey } = await import('@/lib/crypto/post-encryption');
                const journalKey = await getOrCreateJournalKey();
                postKey = await unwrapPostKey(grant.wrappedKey, grant.wrapIv, journalKey);
              } else {
                // Bond grant: use rotation-aware resolver
                const { resolvePostKeyForGrant } = await import('@/lib/crypto/key-rotation');
                const resolved = await resolvePostKeyForGrant(grant.bondId, grant.wrappedKey, grant.wrapIv);
                if (!resolved) {
                  throw new Error('Key mismatch or access denied');
                }
                postKey = resolved;
              }

              newDecrypted[item.id] = await decryptWithPostKey(ciphertextBuffer, item.encryptionIv!, postKey);
              if (item.titleCiphertextBase64 && item.titleIv) {
                newDecryptedTitles[item.id] = await decryptWithPostKey(fromBase64(item.titleCiphertextBase64), item.titleIv, postKey);
              }
            } catch (err) {
              console.error(`[usePostDecryption] Failed to decrypt post ${item.id}:`, err);
              if (err instanceof DOMException && err.name === 'OperationError') {
                newDecrypted[item.id] = '🔒 Key mismatch -- this post was encrypted with a previous key';
              } else {
                newDecrypted[item.id] = '🔒 Decryption failed';
              }
            }
          }
        }
      }

      // Update cache
      cacheRef.current = { ...cacheRef.current, ...newDecrypted };
      setDecryptedContent(prev => ({ ...prev, ...newDecrypted }));
      if (Object.keys(newDecryptedTitles).length > 0) {
        titleCacheRef.current = { ...titleCacheRef.current, ...newDecryptedTitles };
        setDecryptedTitles(prev => ({ ...prev, ...newDecryptedTitles }));
      }
    } catch (err) {
      console.error('[usePostDecryption] Batch decryption error:', err);
    } finally {
      setIsDecrypting(false);
      for (const item of needsDecryption) {
        pendingRef.current.delete(item.id);
      }
    }
  }, [user?.id]);

  // Trigger decryption when items change
  useEffect(() => {
    const encrypted = items.filter(item => item.isEncrypted);
    if (encrypted.length > 0) {
      decryptItems(encrypted);
    }
  }, [items, decryptItems]);

  /**
   * Returns the decrypted content for a post, or the original content
   * if the post isn't encrypted.
   */
  const getContent = useCallback((item: CommunicationItem): string => {
    if (!item.isEncrypted) return item.content ?? '';
    return decryptedContent[item.id] ?? '🔒 Decrypting...';
  }, [decryptedContent]);

  /**
   * Returns the decrypted title for an encrypted post, the plaintext title for
   * an unencrypted post, or undefined while decrypting / when there is no title.
   */
  const getTitle = useCallback((item: CommunicationItem): string | undefined => {
    if (!item.isEncrypted) return item.title || undefined;
    if (!item.titleCiphertextBase64) return undefined; // encrypted post with no title
    return decryptedTitles[item.id] || undefined;
  }, [decryptedTitles]);

  return {
    getContent,
    getTitle,
    isDecrypting,
    decryptedContent,
    decryptedTitles,
  };
}
