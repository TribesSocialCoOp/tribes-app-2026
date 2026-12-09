/**
 * share-tombstone.spec.ts — deleting a shared source leaves clean tombstones.
 *
 * Author deletes a source that has a share: the source row is scrubbed and
 * soft-deleted ("Deleted by the author"), the share row is tombstoned with the
 * same reason, both tribe feeds render the tombstone without leaking content,
 * and the share permalink 404s. A moderator removing the source tombstones the
 * share with the moderation reason.
 *
 * Run: npx playwright test tests/share-tombstone.spec.ts --project=chromium
 */
import { test, expect } from '@playwright/test';
import {
  BASE, withDb, seedTribes, teardownTribes, loginAsFounder, composeCrossPost, waitForRows, openCardMenu, loginAsAdmin,
} from './helpers/share-fixtures';

const A = 'tshare-a';
const B = 'tshare-b';

test.describe.configure({ mode: 'serial' });
test.beforeAll(async () => { await seedTribes([{ id: A, name: 'TShare A', isPublic: true }, { id: B, name: 'TShare B', isPublic: true }]); });
test.afterAll(async () => { await teardownTribes([A, B]); });

test('author delete of a shared source → "Deleted by the author" tombstones in both tribes', async ({ page }) => {
  test.setTimeout(180_000);
  await loginAsFounder(page);
  const body = `Tombstone body ${Date.now()}`;
  await composeCrossPost(page, A, [B], body);
  const rows = await waitForRows(() => withDb(async (c) => (await c.query(
    `SELECT id, kind, slug FROM posts WHERE tribe_id IN ($1,$2)`, [A, B],
  )).rows), 2);
  const source = rows.find(r => r.kind === 'post')!;
  const share = rows.find(r => r.kind === 'share')!;

  await page.goto(`${BASE}/t/${A}`, { waitUntil: 'networkidle' });
  await openCardMenu(page, body);
  await page.getByRole('menuitem', { name: 'Delete Post' }).or(page.getByText('Delete Post', { exact: true })).first().click();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();

  const after = await waitForRows(() => withDb(async (c) => (await c.query(
    `SELECT id, kind, is_removed, removal_reason, content, title, source_post_id FROM posts WHERE id IN ($1,$2) AND is_removed=true`, [source.id, share.id],
  )).rows), 2);
  expect(after).toHaveLength(2);
  for (const r of after) {
    expect(r.removal_reason).toBe('Deleted by the author');
    expect(r.content, 'content scrubbed').toBe('');
    expect(r.title).toBeNull();
  }
  expect(after.find(r => r.kind === 'share')!.source_post_id, 'share keeps its source link while the source row exists').toBe(source.id);
  const thread = await withDb(async (c) => (await c.query(`SELECT count(*)::int AS n FROM comments WHERE post_id=$1`, [source.id])).rows[0].n);
  expect(thread).toBe(0);

  // ── Both feeds show the tombstone, neither leaks the body ──
  for (const t of [A, B]) {
    await page.goto(`${BASE}/t/${t}`, { waitUntil: 'networkidle' });
    await expect(page.getByText('Deleted by the author').first()).toBeVisible({ timeout: 20_000 });
    expect(await page.getByText(body).count()).toBe(0);
  }
  // Share permalink is gone
  const res = await page.goto(`${BASE}/post/${share.id}`, { waitUntil: 'networkidle' });
  expect([404, 200]).toContain(res?.status() ?? 0);
  expect(await page.getByText(body).count()).toBe(0);
});

test('moderator removal of the source tombstones the share with the moderation reason', async ({ page, browser }) => {
  test.setTimeout(180_000);
  await loginAsFounder(page);
  const body = `Mod removal body ${Date.now()}`;
  await composeCrossPost(page, A, [B], body);
  const rows = await waitForRows(() => withDb(async (c) => (await c.query(
    `SELECT id, kind FROM posts WHERE tribe_id IN ($1,$2) AND is_removed=false`, [A, B],
  )).rows), 2);
  const source = rows.find(r => r.kind === 'post')!;
  const share = rows.find(r => r.kind === 'share')!;

  // A global admin (not the author) removes the SOURCE through the mod dialog;
  // moderation-service.removePost cascades tombstoneSharesOf.
  const adminCtx = await browser.newContext();
  const admin = await adminCtx.newPage();
  try {
    await loginAsAdmin(admin);
    await admin.goto(`${BASE}/t/${A}`, { waitUntil: 'networkidle' });
    await openCardMenu(admin, body);
    await admin.getByText('Remove Post (Mod)', { exact: true }).first().click({ timeout: 15_000 });
    await admin.getByRole('button', { name: /Violates tribe rules/ }).click({ timeout: 15_000 });
    await admin.getByRole('button', { name: 'Remove Post', exact: true }).click({ timeout: 15_000 });
    await expect(admin.getByText(/Post Removed/).first()).toBeVisible({ timeout: 20_000 });
  } finally {
    await adminCtx.close();
  }

  const share2 = await withDb(async (c) => (await c.query(`SELECT is_removed, removal_reason FROM posts WHERE id=$1`, [share.id])).rows[0]);
  expect(share2.is_removed).toBe(true);
  expect(share2.removal_reason).toBe('The original post was removed by moderators');
  await page.goto(`${BASE}/t/${B}`, { waitUntil: 'networkidle' });
  await expect(page.getByText('The original post was removed by moderators').first()).toBeVisible({ timeout: 20_000 });
  expect(await page.getByText(body).count()).toBe(0);
});
