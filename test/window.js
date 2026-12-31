'use strict';
// Opens the packaged app on real Windows in test mode, does a run, and presses a sign-in button.
const { _electron } = require('playwright-core');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'two-claudes-window-'));
  const mark = path.join(dir, 'calls.txt');
  // Waits until the stand-in has been called in a way that matches.
  const called = async (want) => {
    let text = '';
    for (let i = 0; i < 80 && !want.test(text); i++) {
      await new Promise((r) => setTimeout(r, 250));
      try { text = fs.readFileSync(mark, 'utf8'); } catch { /* not yet */ }
    }
    assert.match(text, want);
    fs.rmSync(mark, { force: true });
  };
  // Stands in for claude, so the sign-in script can be tested without signing in.
  fs.writeFileSync(path.join(dir, 'claude.cmd'), `@echo off\r\necho %* dir=%CLAUDE_CONFIG_DIR% key=[%ANTHROPIC_API_KEY%] in=%CD%>>"${mark}"\r\n`);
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
      const K = k.toUpperCase();
      await page.click(`#tab-${K}`);
      await page.click(`button[aria-label$="account ${K}"]`);
      await called(new RegExp(`auth status --text dir=.*\\.claude-${k} key=\\[\\]`));
      // This account's project from the run above, and its chat.
      await page.click('#projects button');
      await page.click('text=Open in Claude Code');
      await called(new RegExp(`^ ?dir=.*\\.claude-${k} key=\\[\\] in=.*folders`, 'm'));
      await page.click('.rows button');
      await page.waitForSelector('.chat .said');
      await page.click('text=Continue in Claude Code');
      await called(new RegExp(`--resume"? "?[0-9a-f-]{36}"? dir=.*\\.claude-${k} `));
    }
    await page.screenshot({ path: path.join('dist', 'project.png') });
    // Add a claude.ai project. The browser is not really opened.
    await app.evaluate(({ shell }) => { shell.openExternal = async (url) => { globalThis.openedLink = url; }; });
    await page.click('#tab-A');
    await page.click('#add');
    await page.fill('#add-name', 'My web project');
    await page.fill('#add-link', 'https://example.com/');
    await page.click('text=Add project');
    await page.waitForSelector('#page .note.bad');
    assert.equal(await page.inputValue('#add-name'), 'My web project', 'a mistake does not clear the form');
    await page.screenshot({ path: path.join('dist', 'add.png') });
    await page.fill('#add-link', 'https://claude.ai/code/project/chan_test');
    await page.click('text=Add project');
    await page.click('text=Open on claude.ai');
    assert.equal(await app.evaluate(() => globalThis.openedLink), 'https://claude.ai/code/project/chan_test');
    await page.screenshot({ path: path.join('dist', 'web-project.png') });
    await page.click('text=Remove from list');
    await page.waitForFunction(() => !document.querySelector('#projects').textContent.includes('My web project'));
    assert.deepEqual(problems, []);
    console.log('Window, run, projects, sign-in and Claude Code buttons work on', os.version());
  } finally {
    // The windows it opened wait for a key press, which would keep this test open too.
    for (const t of ['Sign in*', 'Claude Code, account*', 'Administrator:  Sign in*', 'Administrator:  Claude Code, account*']) spawnSync('taskkill', ['/F', '/T', '/FI', `WINDOWTITLE eq ${t}`]);
    await Promise.race([app.close(), new Promise((r) => setTimeout(r, 10000))]);
    app.process().kill();
  }
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
