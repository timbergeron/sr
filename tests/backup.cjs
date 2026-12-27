// Backup and restore through the page itself, plus the compact court controls.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { chromium, webkit } = require('playwright');
const { localURL, routeSite, launchBrowser } = require('./site.cjs');

async function menu(page, name) {
  await page.locator('#setup-button').click();
  return page.getByRole('menuitem', { name, exact: true });
}

async function restore(page, file) {
  const item = await menu(page, 'Restore from Backup…');
  const [picker] = await Promise.all([page.waitForEvent('filechooser'), item.click()]);
  await picker.setFiles(file);
  await page.locator('#restore-dialog').waitFor({ state: 'visible' });
  return page.locator('#restore-title').textContent();
}

async function check(browser, engine, width) {
  const context = await browser.newContext({ viewport: { width, height: 844 }, reducedMotion: 'reduce', acceptDownloads: true });
  const page = await context.newPage(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await routeSite(page, localURL);
  await page.goto(localURL, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => ui.courts.length === 6);

  await page.evaluate(() => { renameCurrentSetup('Varsity'); setPlayerLabel('O1', 'ANA'); });
  const item = await menu(page, 'Back Up All Setups');
  const [download] = await Promise.all([page.waitForEvent('download'), item.click()]);
  // WebKit on Linux reports the spaces as underscores.
  assert.match(download.suggestedFilename(), /^Serve[ _]Receive[ _]setups[ _]\d{4}-\d\d-\d\d\.json$/);
  const file = { name: 'backup.json', mimeType: 'application/json', buffer: fs.readFileSync(await download.path()) };

  assert.equal(await restore(page, file), 'Nothing to restore');
  assert.equal(await page.locator('#restore-confirm').isVisible(), false);
  await page.locator('#restore-cancel').click();
  assert.equal(await restore(page, { ...file, buffer: Buffer.from('{}') }), 'Couldn’t open backup');
  await page.locator('#restore-cancel').click();

  await page.evaluate(() => setPlayerLabel('O1', 'BEA'));
  assert.equal(await restore(page, file), 'Restore 1 setup?');
  await page.locator('#restore-cancel').click();
  assert.equal(await page.evaluate(() => library.setups.length), 1, 'Cancel adds nothing');
  await restore(page, file);
  await page.locator('#restore-confirm').click();
  await page.locator('.notice', { hasText: 'Restored 1 setup' }).waitFor();
  assert.deepEqual(await page.evaluate(() => library.setups.map(s => s.name)), ['Varsity', 'Varsity (backup)']);
  // The last edit is stored even though writes are grouped.
  await page.evaluate(() => setPlayerLabel('O2', 'CAT'));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => ui.courts.length === 6);
  assert.deepEqual(await page.evaluate(() => [library.setups.length, state.playerLabels.O2]), [2, 'CAT']);

  // Reset, Smart Arrange and Court view stay on one line and inside the court's width.
  const row = page.locator(width < 760 ? '#phone-zone-row' : '.card-zone').first();
  const tops = await row.evaluate(el => {
    const box = el.getBoundingClientRect();
    return [...el.querySelectorAll('button')].map(b => b.getBoundingClientRect())
      .map(r => ({ middle: Math.round(r.top + r.height / 2), inside: r.left >= box.left - 1 && r.right <= box.right + 1, width: r.width }));
  });
  assert.equal(tops.length, 3);
  assert.equal(new Set(tops.map(t => t.middle)).size, 1, `controls wrapped at ${width}px: ${JSON.stringify(tops)}`);
  assert.ok(tops.every(t => t.inside && t.width >= 40), JSON.stringify(tops));

  // Smart Arrange returns the court to Receive.
  await page.evaluate(() => { resetCourt(0); setZoneView(0, true); });
  await row.getByRole('button', { name: 'Smart Arrange rotation 1', exact: true }).click();
  assert.deepEqual(await page.evaluate(() => [ui.zoneView.has(0), setupStyleFor(0)]), [false, 'smart']);

  // A message pasted with line breaks still opens its link.
  const link = await page.evaluate(() => currentShareHref());
  await page.evaluate(() => openLinkDialog());
  await page.locator('#open-link-input').fill(`Here's ours\n${link}\nSee you Tuesday`);
  await page.locator('#open-link-input').press('Enter');
  await page.waitForFunction(() => Boolean(pendingImport));

  // An unreadable library offers Restore, and is kept.
  await page.evaluate(() => { finishSaving(); persistenceEnabled = false; localStorage.setItem(LIBRARY_KEY, 'damaged'); });
  await page.goto('about:blank');
  await page.goto(localURL, { waitUntil: 'domcontentloaded' });
  const button = page.locator('#recovery [data-action="restore-backup"]');
  const [picker] = await Promise.all([page.waitForEvent('filechooser'), button.click()]);
  await picker.setFiles(file);
  await page.locator('#restore-confirm').click();
  await page.locator('#recovery').waitFor({ state: 'hidden' });
  assert.deepEqual(await page.evaluate(() => [currentSetupName(), state.playerLabels.O1,
    Object.keys(localStorage).filter(k => k.includes('.unreadable-')).map(k => localStorage.getItem(k))]), ['Varsity', 'ANA', ['damaged']]);
  assert.deepEqual(errors, []);
  await context.close();
  console.log(`PASS: ${engine} ${width}px: backup, restore, refusal, recovery, grouped saves, court controls and pasted messages`);
}

async function main() {
  const engine = process.env.SR_BROWSER || 'webkit';
  const browser = await launchBrowser({ chromium, webkit }[engine]);
  try {
    await Promise.all([320, 390, 800, 1100, 1500].map(width => check(browser, engine, width)));
  } finally { await browser.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
