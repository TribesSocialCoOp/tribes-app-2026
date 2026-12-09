/**
 * private-share.spec.ts — primary post + shares, private → private (post_dek).
 *
 * The founder of two private tribes composes once to both. The server stores
 * ONE ciphertext in encryption_mode='post_dek' with a wrapped DEK per tribe;
 * the share in the second tribe decrypts on the client, and a comment written
 * there is stored encrypted on the source thread.
 *
 * Run: npx playwright test tests/private-share.spec.ts --project=chromium
 */
import { test, expect } from '@playwright/test';
import {
  BASE, withDb, seedTribes, teardownTribes, loginAsFounder, ensureTribeKey, composeCrossPost, waitForRows, sendInlineReply,
} from './helpers/share-fixtures';

const A = 'pshare-a';
const B = 'pshare-b';

test.beforeAll(async () => { await seedTribes([{ id: A, name: 'PShare A', isPublic: false }, { id: B, name: 'PShare B', isPublic: false }]); });
test.afterAll(async () => { await teardownTribes([A, B]); });

test('private cross-post: one post_dek ciphertext, per-tribe DEK grants, decrypts via the share', async ({ page }) => {
  test.setTimeout(240_000);
  await loginAsFounder(page);
  await ensureTribeKey(page, A);
  await ensureTribeKey(page, B);

  const body = `Private cross-post ${Date.now()}`;
  await composeCrossPost(page, A, [B], body);

  const rows = await waitForRows(() => withDb(async (c) => (await c.query(
    `SELECT id, kind, tribe_id, source_post_id, is_encrypted, encryption_mode, content, slug,
            (ciphertext IS NOT NULL) AS has_ct
       FROM posts WHERE tribe_id IN ($1,$2) ORDER BY created_at`, [A, B],
  )).rows), 2);
  expect(rows).toHaveLength(2);
  const source = rows.find(r => r.kind === 'post')!;
  const share = rows.find(r => r.kind === 'share')!;
  expect(source.is_encrypted).toBe(true);
  expect(source.encryption_mode).toBe('post_dek');
  expect(source.has_ct).toBe(true);
  expect(source.content, 'no plaintext body stored').not.toBe(body);
  expect(share.source_post_id).toBe(source.id);
  expect(share.has_ct, 'share carries no ciphertext of its own').toBe(false);
  expect(share.slug, 'encrypted share slug is opaque').toMatch(/^shared-post-/);

  const grants = await withDb(async (c) => (await c.query(
    `SELECT tribe_id FROM post_dek_grants WHERE post_id=$1 ORDER BY tribe_id`, [source.id],
  )).rows.map(r => r.tribe_id));
  expect(grants).toEqual([A, B].sort());

  // ── The share decrypts in B ──
  await page.goto(`${BASE}/t/${B}`, { waitUntil: 'networkidle' });
  await expect(page.getByText(body).first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('share-attribution').first()).toContainText('PShare A');

  // ── Encrypted comment from B lands on the source ──
  await sendInlineReply(page, body, 'Secret reply from B');
  const comments = await waitForRows(() => withDb(async (c) => (await c.query(
    `SELECT post_id, is_encrypted, content FROM comments WHERE post_id=$1`, [source.id],
  )).rows), 1);
  expect(comments[0].is_encrypted, 'comment stored encrypted').toBe(true);
  expect(comments[0].content).not.toContain('Secret reply from B');

  // ── …and decrypts in A ──
  await page.goto(`${BASE}/t/${A}`, { waitUntil: 'networkidle' });
  await expect(page.getByText(body).first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText('Secret reply from B').first()).toBeVisible({ timeout: 30_000 });
});
