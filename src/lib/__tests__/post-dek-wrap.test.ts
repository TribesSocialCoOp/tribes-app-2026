import { describe, it, expect } from 'vitest';
import { generatePostDek, wrapDekForTribe } from '@/lib/crypto/post-content-key';
import { unwrapPostKey, reEncryptPost, decryptWithPostKey } from '@/lib/crypto/post-encryption';
import { generateTribeGroupKey, encryptWithTribeKey } from '@/lib/crypto/tribe-encryption';
import { fromBase64 } from '@/lib/crypto/encoding';

describe('post_dek wrap/unwrap (plan §2.3)', () => {
  it('a DEK wrapped under tribe A and tribe B unwraps with either and decrypts the same ciphertext', async () => {
    const dek = await generatePostDek();
    const keyA = await generateTribeGroupKey();
    const keyB = await generateTribeGroupKey();
    const body = await reEncryptPost('hello from A, readable in B', dek);

    const grantA = await wrapDekForTribe(dek, keyA);
    const grantB = await wrapDekForTribe(dek, keyB);
    expect(grantA.wrappedKey).not.toEqual(grantB.wrappedKey);

    const dekViaB = await unwrapPostKey(grantB.wrappedKey, grantB.wrapIv, keyB);
    expect(await decryptWithPostKey(fromBase64(body.ciphertextBase64), body.iv, dekViaB)).toBe('hello from A, readable in B');
    const dekViaA = await unwrapPostKey(grantA.wrappedKey, grantA.wrapIv, keyA);
    expect(await decryptWithPostKey(fromBase64(body.ciphertextBase64), body.iv, dekViaA)).toBe('hello from A, readable in B');
  });

  it('a wrong tribe key cannot unwrap the DEK', async () => {
    const dek = await generatePostDek();
    const keyA = await generateTribeGroupKey();
    const keyC = await generateTribeGroupKey();
    const grantA = await wrapDekForTribe(dek, keyA);
    await expect(unwrapPostKey(grantA.wrappedKey, grantA.wrapIv, keyC)).rejects.toBeTruthy();
  });

  it('legacy tribe-key ciphertext decrypts with decryptWithPostKey (same AES-GCM shape)', async () => {
    const keyA = await generateTribeGroupKey();
    const enc = await encryptWithTribeKey('legacy body', keyA);
    expect(await decryptWithPostKey(enc.ciphertext, enc.iv, keyA)).toBe('legacy body');
  });
});
