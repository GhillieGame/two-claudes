'use strict';
// Opens the packaged app on real Windows in test mode, does a run, and presses a sign-in button.
const { _electron } = require('playwright-core');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'two-claudes-window-'));
  const mark = path.join(dir, 'login.txt');
  // Stands in for claude, so the sign-in script can be tested without signing in.
  fs.writeFileSync(path.join(dir, 'claude.cmd'), `@echo off\r\necho %* dir=%CLAUDE_CONFIG_DIR% key=[%ANTHROPIC_API_KEY%]>>"${mark}"\r\n`);
  const env = { ...process.env, FAKE_DELAY: '300', ANTHROPIC_API_KEY: 'x' };
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH');
  env[key] = dir + path.delimiter + env[key];
  const app = await _electron.launch({ executablePath: process.argv[2] || path.join('dist', 'win-unpacked', 'Two Claudes.exe'), args: ['--demo'], env });
  try {
    const page = await app.firstWindow();
    const problems = [];
    page.on('pageerror', (e) => problems.push(String(e)));
    await page.waitForSelector('.meter', { timeout: 30000 });
    const shown = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible());
    assert.ok(shown, 'the window is visible');
    await page.fill('#task', 'Make a greeting');
    await page.click('#go');
    await page.waitForSelector('#message.done', { timeout: 60000 });
    assert.match(await page.textContent('#panel'), /full stop/);
    assert.match(await page.textContent('#steps'), /high effort/);
    await page.screenshot({ path: path.join('dist', 'window.png') });
    for (const k of ['a', 'b']) {
      fs.rmSync(mark, { force: true });
      await page.click(`button[aria-label$="account ${k.toUpperCase()}"]`);
      let text = '';
      for (let i = 0; i < 60 && !/auth status/.test(text); i++) {
        await new Promise((r) => setTimeout(r, 250));
        try { text = fs.readFileSync(mark, 'utf8'); } catch { /* not yet */ }
      }
      assert.match(text, new RegExp(`auth login --claudeai dir=.*\\.claude-${k} key=\\[\\]`), text);
    }
    assert.deepEqual(problems, []);
    console.log('Window, run and both sign-in buttons work on', os.version());
  } finally {
    // The sign-in windows wait for a key press, which would keep this test open too.
    spawnSync('taskkill', ['/F', '/T', '/FI', 'WINDOWTITLE eq Sign in*']);
    await Promise.race([app.close(), new Promise((r) => setTimeout(r, 10000))]);
    app.process().kill();
  }
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
