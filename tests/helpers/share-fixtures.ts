/**
 * Shared helpers for the primary-post + shares Playwright specs.
 * Pattern follows encrypted-post-title.spec.ts: throwaway tribes with the test
 * member as founder (private tribes get their key via key-sync genesis on first open).
 */
import { expect, type Page } from '@playwright/test';
import { Client } from 'pg';

export const BASE = 'http://localhost:9002';
const CONN = process.env.DATABASE_URL || 'postgresql://tribes:tribes_dev@127.0.0.1:5432/tribes';
// Not a global admin: the author-delete path is hidden for Admin accounts.
export const FOUNDER = 'test-service-member';

export async function withDb<T>(fn: (c: Client) => Promise<T>): Promise<T> {
  const c = new Client({ connectionString: CONN });
  await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}

export interface TribeSpec { id: string; name: string; isPublic: boolean }

export async function seedTribes(tribes: TribeSpec[], members: string[] = [FOUNDER]) {
  await withDb(async (c) => {
    for (const t of tribes) await teardownTribeSql(c, t.id);
    for (const t of tribes) {
      await c.query(
        `INSERT INTO tribes (id, name, description, slug, is_public, is_nsfw, join_mechanism, created_by)
         VALUES ($1, $2, 'e2e share model', $1, $3, false, 'instant', $4)`,
        [t.id, t.name, t.isPublic, FOUNDER],
      );
      for (const u of members) {
        await c.query(
          `INSERT INTO tribe_members (id, tribe_id, user_id, role) VALUES ($1,$2,$3,$4)`,
          [`tm-${t.id}-${u}`, t.id, u, u === FOUNDER ? 'founder' : 'member'],
        );
      }
    }
    await c.query(
      `UPDATE users SET tos_accepted_version='1.2.0', age_verified_at=now(), show_adult_content_at=now() WHERE id = ANY($1)`,
      [[...members, 'test-service-admin']], // the admin context in the moderation spec must not hit the ToS dialog
    );
  });
}

async function teardownTribeSql(c: Client, tribeId: string) {
  await c.query(`DELETE FROM tribe_key_grants WHERE tribe_key_id IN (SELECT id FROM tribe_keys WHERE tribe_id=$1)`, [tribeId]);
  await c.query(`DELETE FROM post_dek_grants WHERE tribe_id=$1`, [tribeId]);
  await c.query(`DELETE FROM tribe_keys WHERE tribe_id=$1`, [tribeId]);
  // Shares first (FK SET NULL + CHECK), then everything else in the tribe.
  await c.query(`UPDATE posts SET is_removed=true, removal_reason='e2e teardown' WHERE kind='share' AND source_post_id IN (SELECT id FROM posts WHERE tribe_id=$1)`, [tribeId]);
  await c.query(`DELETE FROM posts WHERE tribe_id=$1`, [tribeId]);
  await c.query(`DELETE FROM tribe_members WHERE tribe_id=$1`, [tribeId]);
  await c.query(`DELETE FROM tribes WHERE id=$1`, [tribeId]);
}

export async function teardownTribes(ids: string[]) {
  await withDb(async (c) => { for (const id of ids) await teardownTribeSql(c, id); });
}

export async function loginAsFounder(page: Page) {
  await page.setExtraHTTPHeaders({ 'x-tribes-geo': 'US-CA' });
  await page.route('**/_next/webpack-hmr**', (r) => r.abort());
  await page.goto(`${BASE}/your-comms`, { waitUntil: 'networkidle' });
  if (new URL(page.url()).pathname.startsWith('/login')) {
    await page.waitForSelector('button:has-text("Test Member")', { state: 'visible', timeout: 15_000 });
    await page.click('button:has-text("Test Member")');
    await page.waitForURL('**/your-comms', { timeout: 30_000, waitUntil: 'commit' });
  }
}

export async function deviceHasTribeKey(page: Page, tribeId: string): Promise<boolean> {
  return page.evaluate(async (tid: string) => {
    return await new Promise<boolean>((resolve) => {
      const open = indexedDB.open('tribes_keystore');
      open.onsuccess = () => {
        const db = open.result;
        if (!db.objectStoreNames.contains('tribe_keys_v2')) { db.close(); resolve(false); return; }
        const tx = db.transaction('tribe_keys_v2', 'readonly');
        const g = tx.objectStore('tribe_keys_v2').getAll();
        g.onsuccess = () => { db.close(); resolve((g.result || []).some((e: any) => e.tribeId === tid)); };
        g.onerror = () => { db.close(); resolve(false); };
      };
      open.onerror = () => resolve(false);
    });
  }, tribeId);
}

/** Opens a private tribe as its founder and waits for key-sync genesis. */
export async function ensureTribeKey(page: Page, tribeId: string) {
  await page.goto(`${BASE}/t/${tribeId}`, { waitUntil: 'networkidle' });
  const deadline = Date.now() + 60_000;
  let hasKey = false;
  while (Date.now() < deadline) {
    await page.waitForTimeout(2_500);
    hasKey = await deviceHasTribeKey(page, tribeId);
    if (hasKey) break;
  }
  expect(hasKey, `founder device should hold the key for ${tribeId}`).toBe(true);
}

/**
 * Composes a post in `homeTribe` and cross-posts it to `extraTribes` through
 * the ring selector. Returns the body text used.
 */
export async function composeCrossPost(page: Page, homeTribe: string, extraTribes: string[], body: string) {
  await page.goto(`${BASE}/t/${homeTribe}?compose=true`, { waitUntil: 'networkidle' });
  await expect(page.locator('textarea').first()).toBeVisible({ timeout: 15_000 });
  await page.locator('textarea').first().fill(body);

  // Ring selector → tick the extra tribes
  const ringBtn = page.getByRole('combobox').filter({ hasText: 'My Tribes' }).first();
  await expect(ringBtn).toBeVisible({ timeout: 10_000 });
  await ringBtn.click();
  for (const t of extraTribes) {
    const cb = page.locator(`#tribe-${t}`);
    await expect(cb).toBeVisible({ timeout: 10_000 });
    await expect(cb).toBeEnabled();
    await cb.click();
  }
  await page.keyboard.press('Escape');

  const postBtn = page.getByRole('button', { name: 'Post', exact: true });
  await expect(postBtn).toBeEnabled({ timeout: 10_000 });
  await postBtn.click();
  await expect(page.getByText(/Posted/).first()).toBeVisible({ timeout: 20_000 });
}

export async function waitForRows<T>(fn: () => Promise<T[]>, min: number, timeoutMs = 30_000): Promise<T[]> {
  const deadline = Date.now() + timeoutMs;
  let rows: T[] = [];
  while (Date.now() < deadline) {
    rows = await fn();
    if (rows.length >= min) return rows;
    await new Promise(r => setTimeout(r, 1_000));
  }
  return rows;
}

/** Opens the ⋮ menu on the tribe post card that contains `text`. */
export async function openCardMenu(page: Page, text: string) {
  const card = page.locator('[id^="post-"]').filter({ hasText: text }).first();
  await expect(card).toBeVisible({ timeout: 20_000 });
  await card.getByRole('button', { name: 'Post actions' }).click();
  return card;
}

/** Desktop inline reply on the tribe post card containing `text`. */
export async function sendInlineReply(page: Page, text: string, reply: string) {
  const card = page.locator('[id^="post-"]').filter({ hasText: text }).first();
  await expect(card).toBeVisible({ timeout: 20_000 });
  await card.getByRole('button', { name: 'Reply' }).click();
  const box = card.locator('textarea').last();
  await expect(box).toBeVisible({ timeout: 10_000 });
  await box.fill(reply);
  // The send button is the icon-only button inside the inline reply box.
  await card.locator('button:has(svg.lucide-send):not(:has-text("Reply"))').last().click();
  await expect(page.getByText(/Reply sent/).first()).toBeVisible({ timeout: 20_000 });
}

export async function loginAsAdmin(page: Page) {
  await page.setExtraHTTPHeaders({ 'x-tribes-geo': 'US-CA' });
  await page.route('**/_next/webpack-hmr**', (r) => r.abort());
  await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
  await page.waitForSelector('button:has-text("Test Admin")', { state: 'visible', timeout: 15_000 });
  await page.click('button:has-text("Test Admin")');
  await page.waitForURL('**/your-comms', { timeout: 30_000, waitUntil: 'commit' });
}
