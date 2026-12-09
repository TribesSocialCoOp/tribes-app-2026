/* Demo recorder for the primary post + shares model. Not a test. */
import { chromium } from '@playwright/test';
import {
  BASE, seedTribes, teardownTribes, loginAsFounder, composeCrossPost, openCardMenu, sendInlineReply,
} from './share-fixtures';

const OUT = process.env.DEMO_OUT || '/private/tmp/claude-501/s/118002934736/scratchpad/video';
const A = 'demo-makers';
const B = 'demo-builders';
const C = 'demo-tinkerers';
const pause = (ms: number) => new Promise(r => setTimeout(r, ms));

async function caption(page: any, text: string) {
  await page.evaluate((t: string) => {
    let el = document.getElementById('demo-caption');
    if (!el) {
      el = document.createElement('div');
      el.id = 'demo-caption';
      Object.assign(el.style, {
        position: 'fixed', left: '50%', bottom: '28px', transform: 'translateX(-50%)',
        background: 'rgba(17,17,17,.88)', color: '#fff', padding: '12px 20px', borderRadius: '12px',
        font: '600 18px system-ui, sans-serif', zIndex: '99999', pointerEvents: 'none', maxWidth: '80vw',
      });
      document.body.appendChild(el);
    }
    el.textContent = t;
  }, text);
}

(async () => {
  await seedTribes([
    { id: A, name: 'Makers', isPublic: true },
    { id: B, name: 'Builders', isPublic: true },
    { id: C, name: 'Tinkerers', isPublic: true },
  ]);
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, recordVideo: { dir: OUT, size: { width: 1280, height: 800 } } });
  const page = await ctx.newPage();
  try {
    await loginAsFounder(page);
    await caption(page, '1. Compose once in Makers, tick Builders in the ring selector');
    await pause(1500);
    const body = 'One post, shared not copied. Comments and reactions stay on the original.';
    await composeCrossPost(page, A, [B], body);
    await caption(page, 'Posted to Makers, shared to Builders');
    await pause(2500);

    await caption(page, '2. Builders sees the share with attribution');
    await page.goto(`${BASE}/t/${B}`, { waitUntil: 'networkidle' });
    await page.getByText(body).first().waitFor({ timeout: 20_000 });
    await caption(page, '2. Builders sees the share with attribution');
    await page.getByTestId('share-attribution').first().scrollIntoViewIfNeeded();
    await pause(3000);

    await caption(page, '3. A reply written in Builders...');
    await sendInlineReply(page, body, 'Replying from Builders');
    await pause(2000);

    await page.goto(`${BASE}/t/${A}`, { waitUntil: 'networkidle' });
    await page.getByText('Replying from Builders').first().waitFor({ timeout: 20_000 });
    await caption(page, '...shows up on the original in Makers. "Also in Builders" chip on the source.');
    await page.getByTestId('shared-to-chip').first().scrollIntoViewIfNeeded();
    await pause(3500);

    await caption(page, '4. Share an existing post to another tribe from the menu');
    await openCardMenu(page, body);
    await pause(1200);
    await page.getByTestId('menu-share-to-tribe').click();
    await page.getByTestId('share-dialog').waitFor({ timeout: 15_000 });
    await caption(page, '4. Share dialog: Builders already checked, Tinkerers available');
    await pause(2500);
    await page.locator(`#share-${C}`).click();
    await pause(800);
    await page.getByTestId('share-confirm').click();
    await pause(2500);

    await caption(page, '5. Your Comms shows the post once, not three times');
    await page.goto(`${BASE}/your-comms`, { waitUntil: 'networkidle' });
    await page.getByText(body).first().waitFor({ timeout: 20_000 });
    await caption(page, '5. Your Comms shows the post once, not three times');
    await pause(3000);

    await caption(page, '6. Retract the share from Tinkerers');
    await page.goto(`${BASE}/t/${C}`, { waitUntil: 'networkidle' });
    await page.getByText(body).first().waitFor({ timeout: 20_000 });
    await caption(page, '6. Retract the share from Tinkerers');
    await openCardMenu(page, body);
    await pause(1000);
    await page.getByTestId('menu-remove-share').click();
    await pause(1200);
    await page.getByRole('button', { name: 'Remove', exact: true }).click();
    await pause(2500);

    await caption(page, '7. Author deletes the original in Makers...');
    await page.goto(`${BASE}/t/${A}`, { waitUntil: 'networkidle' });
    await page.getByText(body).first().waitFor({ timeout: 20_000 });
    await caption(page, '7. Author deletes the original in Makers...');
    await openCardMenu(page, body);
    await pause(1000);
    await page.getByText('Delete Post', { exact: true }).first().click();
    await pause(1200);
    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    await pause(2500);

    await page.goto(`${BASE}/t/${B}`, { waitUntil: 'networkidle' });
    await page.getByText('Deleted by the author').first().waitFor({ timeout: 20_000 });
    await caption(page, '...and Builders gets a clean "Deleted by the author" tombstone, no content leak.');
    await pause(4000);
  } finally {
    await ctx.close();
    await browser.close();
    await teardownTribes([A, B, C]);
  }
})();
