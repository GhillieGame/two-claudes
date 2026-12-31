'use strict';
// Runs the whole app against the stand-in command. Uses no Claude usage.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const { createEngine, parseUsage, accountDir } = require('../engine');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'two-claudes-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const engines = [];
function startApp(extra = {}, options = {}) {
  const logFile = path.join(tmp, `calls-${engines.length}.jsonl`);
  const engine = createEngine({
    demo: true, home: tmp, runsDir: path.join(tmp, 'runs'), ...options,
    env: { ...process.env, FAKE_LOG: logFile, FAKE_DELAY: '50', ANTHROPIC_API_KEY: 'x', Anthropic_Auth_Token: 'x', TYPESAFE_API_KEY: 'x', JEV_URL: 'x', CLAUDE_CODE_OAUTH_TOKEN: 'x', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9', ...extra },
  });
  engines.push(engine);
  return Object.assign(engine, { logFile });
}
let n = 0;
const folder = () => { const d = path.join(tmp, `my project ${++n}`); fs.mkdirSync(d); return d; };
const allCalls = (app) => (fs.existsSync(app.logFile) ? fs.readFileSync(app.logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
const calls = (app) => allCalls(app).filter((x) => x.event !== 'usage');
async function until(check) {
  for (let i = 0; i < 300; i++) { const v = check(); if (v) return v; await sleep(50); }
  assert.fail('timed out');
}
const checked = (app) => until(() => { const u = app.state().usage; return !u.checking && u; });
async function run(app, task, dir = folder()) {
  await checked(app);
  fs.rmSync(app.logFile, { force: true });
  app.run({ task, folder: dir });
  return until(() => { const s = app.state().run; return s.status !== 'running' && s; });
}

let app;
before(() => { app = startApp(); });
after(() => { engines.forEach((e) => e.shutdown()); fs.rmSync(tmp, { recursive: true, force: true }); });

test('build, review and fix run one at a time with the right account and tools', async () => {
  const dir = folder();
  const task = 'Say "hi" & echo %PATH% > x | é\nsecond line';
  const s = await run(app, task, dir);
  assert.equal(s.status, 'done', s.message);
  assert.deepEqual(s.steps.map((x) => x.status), ['done', 'done', 'done']);
  assert.match(s.result, /full stop/);
  assert.match(s.review, /VERDICT: ISSUES/);
  assert.deepEqual(s.files, ['added: hello.txt']);
  const c = calls(app);
  assert.deepEqual(c.map((x) => x.who + x.event), ['astart', 'aend', 'bstart', 'bend', 'astart', 'aend']);
  const [build, , review, , fix] = c;
  assert.equal(build.configDir, path.join(tmp, '.claude-a'));
  assert.equal(review.configDir, path.join(tmp, '.claude-b'));
  for (const x of [build, review, fix]) {
    assert.equal(x.args[0], '-p');
    assert.deepEqual(x.leaked, []);
    assert.equal(fs.realpathSync(x.cwd), fs.realpathSync(dir));
  }
  for (const x of [build, review, fix]) assert.ok(fs.existsSync(path.join(x.args[x.args.indexOf('--plugin-dir') + 1], 'hooks', 'register.tsx')));
  assert.deepEqual(s.steps.map((x) => x.effort), ['medium', 'high', 'medium']);
  assert.ok(s.log.some((l) => /effortless picked high effort for this step \(stand-in choice\)/.test(l.text)));
  assert.ok(build.prompt.includes(task), 'task arrives unchanged through stdin');
  assert.equal(review.args[review.args.indexOf('--tools') + 1], 'Read,Glob,Grep');
  assert.ok(review.args.includes('--restricted') && review.args.includes('--strict-mcp-config'));
  assert.ok(review.prompt.includes('added: hello.txt'));
  assert.equal(fix.args[fix.args.indexOf('--resume') + 1], '11111111-2222-4333-8444-55555555555a');
});
test('says so when effortless picks nothing', async () => {
  const s = await run(app, '[no-effort] [clean]');
  assert.equal(s.status, 'done');
  assert.equal(s.steps[0].effort, undefined);
  assert.ok(s.log.some((l) => /did not pick/.test(l.text)));
});
test('fix step is skipped when B finds nothing', async () => {
  const s = await run(app, '[clean]');
  assert.equal(s.status, 'done');
  assert.equal(s.steps[2].status, 'skipped');
});
for (const [word, who, count] of [['limit-a', 'A', 1], ['limit-b', 'B', 2], ['limit-text-b', 'B', 2], ['extra-usage-b', 'B', 2]]) {
  test(`${word}: stops, names the account, starts nothing else`, async () => {
    const s = await run(app, `[${word}]`);
    assert.equal(s.status, 'limit');
    assert.match(s.message, new RegExp(`Account ${who} has reached its usage limit`));
    assert.equal(s.steps[count - 1].status, 'limit');
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(calls(app).filter((x) => x.event === 'start').length, count);
  });
}
test('stops if claude would use an API key', async () => {
  const s = await run(app, '[api-key-a]');
  assert.equal(s.status, 'error');
  assert.match(s.message, /API key/);
});
test('other errors are reported as errors, not limits', async () => {
  const s = await run(app, '[error-a]');
  assert.equal(s.status, 'error');
  assert.match(s.message, /500/);
});
test('Stop button ends the run; a second run cannot start meanwhile', async () => {
  await checked(app);
  app.run({ task: '[slow]', folder: folder() });
  assert.throws(() => app.run({ task: 'x' }), /already/);
  await sleep(500);
  app.stop();
  const s = await until(() => { const r = app.state().run; return r.status !== 'running' && r; });
  assert.equal(s.status, 'stopped');
});
test('signed-out account stops before any step', async () => {
  const other = startApp({ FAKE_SIGNED_OUT: 'b' });
  const s = await run(other, 'x');
  assert.equal(s.status, 'error');
  assert.match(s.message, /Account B is not signed in/);
  assert.equal(calls(other).length, 0);
  assert.equal(other.state().usage.B.signedIn, false);
});
test('bad input is refused; an empty folder field makes a new folder', async () => {
  for (const b of [{ task: ' ' }, { task: 'x', folder: 'relative' }, { task: 'x', folder: path.join(tmp, 'nope') }, { task: 'x', folder: os.homedir() }, { task: 'x', folder: path.parse(os.homedir()).root }]) {
    assert.throws(() => app.run(b), undefined, JSON.stringify(b));
  }
  const s = await run(app, '[clean]', '');
  assert.equal(path.dirname(s.cwd), path.join(tmp, 'runs'));
});
test('usage text from Claude Code is read', () => {
  assert.deepEqual(parseUsage('You are using your subscription\n\nCurrent session: 4% used · resets Dec 30, 3pm (UTC)\nCurrent week (all models): 32.5% used\nTotal: 5% used'), [
    { label: 'Current session', percent: 4, resets: 'Dec 30, 3pm (UTC)' },
    { label: 'Current week (all models)', percent: 32.5, resets: '' },
  ]);
  assert.deepEqual(parseUsage('Estimated cost: $0.0000'), []);
});
test('usage of both accounts is checked, kept apart and saved', async () => {
  const usageFile = path.join(tmp, 'usage.json');
  const other = startApp({}, { usageFile });
  other.state();
  const u = await checked(other);
  assert.deepEqual(u.A.windows.map((w) => w.percent), [38, 61]);
  assert.deepEqual(u.B.windows.map((w) => w.percent), [82, 94]);
  assert.equal(u.A.plan, 'max');
  assert.deepEqual(allCalls(other).map((x) => x.event), ['usage', 'usage'], 'only the free check ran');
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(usageFile, 'utf8')).A), ['windows', 'updated', 'email']);
  assert.equal(startApp({}, { usageFile }).state().usage.B.windows[1].percent, 94, 'shown again after a restart');
});
test('usage comes from run events when the usage command gives no limits', async () => {
  const other = startApp({ FAKE_NO_LIMITS: '1' });
  other.state();
  assert.match((await checked(other)).A.note, /after the first run/);
  const s = await run(other, 'x');
  assert.equal(s.steps[0].tokens, 1234);
  const u = await checked(other);
  assert.deepEqual(u.A.windows.map((w) => [w.label, w.percent]), [['Current session', 44], ['Current week (all models)', 62]]);
  await run(other, '[limit-b]');
  assert.equal((await checked(other)).B.windows[0].percent, 100);
});
test('projects and chats of each account are listed and kept apart', async () => {
  const home = fs.mkdtempSync(path.join(tmp, 'home-'));
  const other = startApp({}, { home });
  assert.deepEqual(await other.projects('A'), []);
  const dir = folder();
  await run(other, 'Say hello\nto everyone', dir);
  const [a] = await other.projects('A'), [b] = await other.projects('B');
  assert.equal(a.name, path.basename(dir));
  assert.equal(fs.realpathSync(a.folder), fs.realpathSync(dir));
  assert.equal((await other.projects('A')).length, 1);
  const p = await other.project('A', a.id);
  assert.equal(p.list[0].title, 'Say hello to everyone');
  assert.equal((await other.project('B', b.id)).list[0].title, 'Review: Say hello to everyone');
  const chat = await other.chat('A', a.id, p.list[0].id);
  assert.deepEqual(chat.messages.map((m) => m.who), ['you', 'tools', 'claude', 'you', 'tools', 'claude']);
  assert.equal(chat.messages[0].text, 'Say hello\nto everyone');
  await run(other, 'Build a tiny clock', '');
  assert.ok((await other.projects('B')).some((x) => x.name === 'Build a tiny clock'), 'folders made by the app are named after the task');
});
test('added projects are listed, joined with the chats of their folder, and kept', async () => {
  const home = fs.mkdtempSync(path.join(tmp, 'home-')), savedFile = path.join(home, 'projects.json');
  const one = startApp({}, { home, savedFile });
  const dir = fs.realpathSync(folder()), link = 'https://claude.ai/code/project/chan_01Abc';
  const web = one.addProject('A', { name: 'On the web', link: link + '?thread=x#y' });
  const both = one.addProject('A', { link: 'https://claude.ai/project/0a-1b', folder: dir });
  assert.equal(one.projectLink('A', web), link);
  assert.deepEqual((await one.project('A', both)).list, []);
  await run(one, 'Say hello', dir);
  const two = startApp({}, { home, savedFile });
  assert.deepEqual((await two.projects('A')).map((p) => [p.name, p.chats]), [['On the web', 0], [path.basename(dir), 1]], 'the folder is not listed twice');
  const p = await two.project('A', both);
  assert.equal((await two.chat('A', p.chatsIn, p.list[0].id)).messages[0].text, 'Say hello');
  assert.ok((await two.projects('B')).every((x) => !x.added), 'only in the account it was added to');
  assert.throws(() => two.projectLink('B', web));
  assert.throws(() => two.addProject('A', { name: 'again', link }), /already in the list/);
  two.removeProject('A', both);
  assert.deepEqual((await two.projects('A')).map((x) => !!x.added), [true, false], 'its chats are still there');
});
test('only links to claude.ai projects and real folders can be added', () => {
  for (const link of ['http://claude.ai/code/project/x', 'https://claude.ai.evil.com/project/x', 'https://claude.ai@evil.com/project/x', 'https://claude.ai:8443/project/x', 'https://claude.ai/logout', 'file:///C:/x', 'javascript:alert(1)', 'calc.exe']) {
    assert.throws(() => app.addProject('A', { name: 'x', link }), /not a link/, link);
  }
  assert.throws(() => app.addProject('A', { name: 'x' }), /Paste a claude.ai/);
  assert.throws(() => app.addProject('A', { link: 'https://claude.ai/project/x' }), /name/);
  assert.throws(() => app.addProject('A', { folder: path.join(tmp, 'missing') }), /does not exist/);
  assert.throws(() => app.addProject('C', { name: 'x', link: 'https://claude.ai/project/x' }), /Unknown account/);
});
test('project and chat ids cannot reach other files', async () => {
  fs.mkdirSync(path.join(tmp, '.claude-a'), { recursive: true });
  fs.writeFileSync(path.join(tmp, '.claude-a', '.credentials.json'), 'secret');
  for (const id of ['..', '.', '../..', 'a/b', 'a\\b', '', null, 'C:']) await assert.rejects(async () => app.project('A', id), undefined, String(id));
  await assert.rejects(async () => app.chat('A', 'x', '../../.credentials'));
  assert.throws(() => app.projects('C'));
  assert.throws(() => app.terminal('A', '" & calc'));
});
test('runs are kept after a restart and can be removed', async () => {
  const historyDir = path.join(tmp, 'history');
  const one = startApp({}, { historyDir });
  const s = await run(one, '[clean] remember me');
  await checked(one);
  const two = startApp({}, { historyDir });
  assert.deepEqual(two.state().runs.map((r) => [r.id, r.title, r.status, r.chosen]), [[s.id, '[clean] remember me', 'done', true]]);
  assert.match(two.getRun(s.id).review, /NO ISSUES/);
  const file = path.join(historyDir, fs.readdirSync(historyDir)[0]);
  fs.writeFileSync(file, JSON.stringify({ ...two.getRun(s.id), status: 'running' }));
  assert.match(startApp({}, { historyDir }).getRun(s.id).message, /app closed/);
  two.removeRun(s.id);
  assert.deepEqual([two.state().runs, fs.readdirSync(historyDir)], [[], []]);
});
test('accounts use .claude-a and .claude-b in the user folder', () => {
  assert.equal(accountDir('/h', 'A'), path.join('/h', '.claude-a'));
  assert.equal(accountDir('/h', 'B'), path.join('/h', '.claude-b'));
});
