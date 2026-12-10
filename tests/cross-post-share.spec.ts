/**
 * cross-post-share.spec.ts — primary post + shares, public → public.
 *
 * Composing to two public tribes creates ONE source row and ONE share row.
 * The share renders the source content with "Shared by … from …" attribution,
 * a comment written on the share lands on the source thread, the intercom
 * feed shows the post once, and the sharer can retract the share.
 *
 * Run: npx playwright test tests/cross-post-share.spec.ts --project=chromium
 */
import { test, expect } from '@playwright/test';
import {
  BASE, withDb, seedTribes, teardownTribes, loginAsFounder, composeCrossPost, waitForRows, openCardMenu, sendInlineReply,
} from './helpers/share-fixtures';

const A = 'xshare-a';
const B = 'xshare-b';

test.describe.configure({ mode: 'serial' });
test.beforeAll(async () => { await seedTribes([{ id: A, name: 'XShare A', isPublic: true }, { id: B, name: 'XShare B', isPublic: true }]); });
test.afterAll(async () => { await teardownTribes([A, B]); });

test('cross-post creates one source + one share, with canonical thread and feed dedupe', async ({ page }) => {
  test.setTimeout(180_000);
  await loginAsFounder(page);

  const body = `Cross-post body ${Date.now()}`;
  await composeCrossPost(page, A, [B], body);

  // ── DB shape ──
  const rows = await waitForRows(() => withDb(async (c) => (await c.query(
    `SELECT id, kind, tribe_id, source_post_id, content FROM posts WHERE tribe_id IN ($1,$2) ORDER BY created_at`, [A, B],
  )).rows), 2);
  expect(rows).toHaveLength(2);
  const source = rows.find(r => r.kind === 'post')!;
  const share = rows.find(r => r.kind === 'share')!;
  expect(source.tribe_id).toBe(A);
  expect(source.content).toBe(body);
  expect(share.tribe_id).toBe(B);
  expect(share.source_post_id).toBe(source.id);
  expect(share.content, 'share rows carry no content').toBe('');

  // ── Share renders source content + attribution in B ──
  await page.goto(`${BASE}/t/${B}`, { waitUntil: 'networkidle' });
  await expect(page.getByText(body).first()).toBeVisible({ timeout: 20_000 });
  const attribution = page.getByTestId('share-attribution').first();
  await expect(attribution).toBeVisible();
  await expect(attribution).toContainText('Shared by');
  await expect(attribution).toContainText('XShare A');

  // ── Source shows "Also in XShare B" ──
  await page.goto(`${BASE}/t/${A}`, { waitUntil: 'networkidle' });
  await expect(page.getByTestId('shared-to-chip').first()).toContainText('XShare B', { timeout: 20_000 });

  // ── A comment written on the share lands on the source thread ──
  await page.goto(`${BASE}/t/${B}`, { waitUntil: 'networkidle' });
  await sendInlineReply(page, body, 'Reply from tribe B');
  const comments = await waitForRows(() => withDb(async (c) => (await c.query(
    `SELECT post_id FROM comments WHERE content='Reply from tribe B'`,
  )).rows), 1);
  expect(comments[0].post_id, 'comment stored on the canonical source').toBe(source.id);
  // visible from A too
  await page.goto(`${BASE}/t/${A}`, { waitUntil: 'networkidle' });
  await expect(page.getByText('Reply from tribe B').first()).toBeVisible({ timeout: 20_000 });

  // ── Unified feed shows the post once ──
  await page.goto(`${BASE}/your-comms`, { waitUntil: 'networkidle' });
  await expect(page.getByText(body).first()).toBeVisible({ timeout: 20_000 });
  expect(await page.getByText(body).count()).toBe(1);

  // ── Sharer retracts the share from B ──
  await page.goto(`${BASE}/t/${B}`, { waitUntil: 'networkidle' });
  await openCardMenu(page, body);
  await page.getByTestId('menu-remove-share').click();
  await page.getByRole('button', { name: 'Remove', exact: true }).click();
  const left = await waitForRows(() => withDb(async (c) => (await c.query(
    `SELECT id FROM posts WHERE id=$1`, [share.id],
  )).rows), 0, 5_000);
  const deadline = Date.now() + 20_000;
  let gone = left.length === 0;
  while (!gone && Date.now() < deadline) {
    await page.waitForTimeout(1_000);
    gone = (await withDb(async (c) => (await c.query(`SELECT id FROM posts WHERE id=$1`, [share.id])).rows)).length === 0;
  }
  expect(gone, 'share row hard-deleted on retraction').toBe(true);
  const src = await withDb(async (c) => (await c.query(`SELECT is_removed FROM posts WHERE id=$1`, [source.id])).rows[0]);
  expect(src.is_removed, 'source untouched by retraction').toBe(false);
});

test('share dialog: public source cannot be shared into a private tribe, can be shared to another public tribe', async ({ page }) => {
  test.setTimeout(120_000);
  const C = 'xshare-c';
  const P = 'xshare-p';
  await seedTribes([{ id: C, name: 'XShare C', isPublic: true }, { id: P, name: 'XShare Private', isPublic: false }]);
  try {
    await loginAsFounder(page);
    const body = `Dialog share body ${Date.now()}`;
    await composeCrossPost(page, A, [], body);
    await page.goto(`${BASE}/t/${A}`, { waitUntil: 'networkidle' });
    await openCardMenu(page, body);
    await page.getByTestId('menu-share-to-tribe').click();
    await expect(page.getByTestId('share-dialog')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId(`share-target-${P}`)).toHaveAttribute('data-eligible', 'false');
    await expect(page.getByTestId(`share-target-${C}`)).toHaveAttribute('data-eligible', 'true');
    await page.locator(`#share-${C}`).click();
    await page.getByTestId('share-confirm').click();
    const shares = await waitForRows(() => withDb(async (c) => (await c.query(
      `SELECT tribe_id FROM posts WHERE kind='share' AND source_post_id=(SELECT id FROM posts WHERE content=$1 AND kind='post')`, [body],
    )).rows), 1);
    expect(shares.map(s => s.tribe_id)).toEqual([C]);
  } finally {
    await teardownTribes([C, P]);
  }
});
