'use strict';
// Waits for the installed app to download the new version, then presses its button.
const { _electron } = require('playwright-core');
(async () => {
  const [exe, wanted] = process.argv.slice(2);
  const app = await _electron.launch({ executablePath: exe });
  const page = await app.firstWindow();
  await page.waitForSelector('#install:not([hidden])', { timeout: 240000 });
  const text = await page.textContent('#update');
  console.log(text);
  if (!text.includes(wanted)) throw new Error(`Expected ${wanted}`);
  await page.click('#install').catch(() => {}); // the app closes at once
  await new Promise((r) => setTimeout(r, 3000));
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
