'use strict';
// Account A builds, account B reviews (read-only), account A fixes.
// Runs the normal claude command. Never reads or stores credentials.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const projects = require('./projects');
const { createSaved, sameFolder } = require('./saved');

const WIN = process.platform === 'win32';
const accountDir = (home, account) => path.join(home, account === 'B' ? '.claude-b' : '.claude-a');

const COMMON_ARGS = ['-p', '--output-format', 'stream-json', '--verbose'];
// A may edit files in the project folder. Other shell commands are refused.
// To let A run some commands too, add for example: '--allowedTools', 'Bash(npm test)'
const BUILDER_ARGS = [...COMMON_ARGS, '--permission-mode', 'acceptEdits'];
// B only has tools that read. --restricted also ignores settings files (so a
// project cannot add hooks) and keeps file access inside the project folder.
const REVIEWER_ARGS = [...COMMON_ARGS, '--tools', 'Read,Glob,Grep', '--restricted', '--strict-mcp-config'];

// Anything here would make claude use something other than the signed-in subscription.
const REMOVED_ENV = new Set([
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN',
  // With these, the effortless plugin would send prompts to a third party (TypeSafe).
  'TYPESAFE_API_KEY', 'JEV_URL',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
]);

// "/usage" is answered by Claude Code itself: no model call, no usage spent.
const USAGE_ARGS = ['-p', '--output-format', 'json', '--tools', '', '--restricted', '--strict-mcp-config', '--no-session-persistence'];
const REFRESH_MS = 5 * 60 * 1000;

class Stop extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function findClaude() {
  const key = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH');
  const dirs = ((key && process.env[key]) || '').split(path.delimiter)
    .map((d) => d.replace(/^"|"$/g, '')).filter((d) => path.isAbsolute(d));
  dirs.push(path.join(os.homedir(), '.local', 'bin'));
  for (const dir of dirs) {
    for (const name of WIN ? ['claude.exe', 'claude.cmd'] : ['claude']) {
      const file = path.join(dir, name);
      if (fs.existsSync(file)) return file;
    }
  }
  throw new Error('The claude command was not found. Install Claude Code, then start this app again.');
}

// File list with times and sizes, so B can be told which files A changed.
function snapshot(root) {
  const files = new Map();
  const pending = [root];
  while (pending.length && files.size < 20000) {
    const dir = pending.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== '.git' && e.name !== 'node_modules') pending.push(full);
      } else if (e.isFile()) {
        try { const s = fs.statSync(full); files.set(path.relative(root, full), `${s.mtimeMs}:${s.size}`); } catch { /* gone */ }
      }
    }
  }
  return files;
}

function changes(before, after) {
  const list = [];
  for (const [f, v] of after) if (!before.has(f)) list.push(`added: ${f}`); else if (before.get(f) !== v) list.push(`changed: ${f}`);
  for (const f of before.keys()) if (!after.has(f)) list.push(`deleted: ${f}`);
  return list.sort();
}

const buildPrompt = (task) => `Do the following task. Work only inside the current folder. You are running without a person present, so make sensible choices instead of asking questions. If you cannot run a command here, carry on and say what was not run. Finish with a short summary of what you did, how to use it, and anything not tested.

TASK:
${task}`;

const reviewPrompt = (task, summary, changed) => `Another developer has just worked on the task below in the current folder. Review their work. You can only read files. Look for real problems: bugs, missed requirements, security issues, and claims in their summary that the files do not support. Do not list matters of taste.

For each problem give the file, what goes wrong, and how to fix it. The last line of your reply must be exactly one of:
VERDICT: ISSUES
VERDICT: NO ISSUES

TASK:
${task}

FILES CHANGED:
${changed.slice(0, 200).join('\n') || '(none)'}${changed.length > 200 ? `\n... and ${changed.length - 200} more` : ''}

THEIR SUMMARY:
${summary}`;

const fixPrompt = (review) => `A reviewer checked your work and reported the points below. Check each one against the files. Fix the ones that are right. If one is wrong, leave the code alone and say why. Finish with a summary that stands on its own: what was built, how to use it, what you fixed after the review, and anything not tested.

REVIEW:
${review}`;

// Reads lines such as "Current session: 4% used · resets Dec 30, 3pm".
function parseUsage(text) {
  const windows = [];
  for (const line of String(text).split('\n')) {
    const m = line.match(/^\s*(Current [^:]+):\s*(\d+(?:\.\d+)?)%\s*used(?:\s*\W\s*resets\s+(.+?))?\s*$/i);
    if (m) windows.push({ label: m[1], percent: Number(m[2]), resets: m[3] || '' });
  }
  return windows;
}
const WINDOW_LABELS = {
  five_hour: 'Current session', seven_day: 'Current week (all models)',
  seven_day_opus: 'Current week (Opus only)', seven_day_sonnet: 'Current week (Sonnet only)',
};

// options: home (holds .claude-a and .claude-b), historyDir (optional), savedFile (optional), onEnd(run), pluginDir (the effortless plugin), demo, standIn (path, optional), runsDir, usageFile (optional), env (for tests)
function createEngine(options) {
  const baseEnv = options.env || process.env;
  const dirOf = (account) => {
    if (account !== 'A' && account !== 'B') throw new Error('Unknown account.');
    return accountDir(options.home || os.homedir(), account);
  };
  const pluginDir = options.pluginDir || path.join(__dirname, 'plugins', 'effortless');
  const children = new Set();
  let job = null;

  function childEnv(account) {
    const env = {};
    for (const [k, v] of Object.entries(baseEnv)) {
      const name = k.toUpperCase(); // Windows variable names ignore case
      if (!REMOVED_ENV.has(name) && name !== 'CLAUDE_CONFIG_DIR') env[k] = v;
    }
    env.CLAUDE_CONFIG_DIR = dirOf(account);
    return env;
  }

  // Prompts never go on the command line (they go through stdin), so every argument
  // here is a fixed string or a checked session id.
  function startClaude(account, args, cwd, extraEnv) {
    const opts = { cwd, env: { ...childEnv(account), ...extraEnv }, windowsHide: true, detached: !WIN, stdio: 'pipe' };
    let child;
    if (options.demo) {
      opts.env.ELECTRON_RUN_AS_NODE = '1'; // lets the app's own exe run the stand-in script
      child = spawn(process.execPath, [options.standIn || path.join(__dirname, 'test', 'fake-claude.js'), ...args], opts);
    } else {
      const file = findClaude();
      if (file.endsWith('.cmd')) {
        // npm installs give a .cmd file, which Windows can only start through cmd.exe.
        const line = [file, ...args].map((a) => `"${a}"`).join(' ');
        child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], { ...opts, windowsVerbatimArguments: true });
      } else child = spawn(file, args, opts);
    }
    children.add(child);
    child.on('close', () => children.delete(child));
    child.on('error', () => children.delete(child));
    return child;
  }

  function killTree(child) {
    if (!child || !child.pid || child.exitCode !== null || child.signalCode !== null) return;
    if (WIN) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    else try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
  }

  // Runs a command that spends no usage and returns its output.
  function quick(account, args, input, onChild) {
    return new Promise((resolve, reject) => {
      const child = startClaude(account, args, os.homedir());
      if (onChild) onChild(child);
      let out = '';
      const timer = setTimeout(() => killTree(child), 45000);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.resume();
      child.stdin.on('error', () => {});
      child.stdin.end(input || '');
      child.on('error', (e) => { clearTimeout(timer); reject(e); });
      child.on('close', () => { clearTimeout(timer); resolve(out); });
    });
  }

  // ---------- accounts and usage ----------

  const usage = (() => {
    const blank = () => ({ signedIn: null, email: '', plan: '', windows: [], updated: 0, note: '' });
    const accounts = { A: blank(), B: blank() };
    let checking = false, lastCheck = 0, usageCommandOk = true;
    if (options.usageFile) {
      try { // percentages and reset times from last time
        const saved = JSON.parse(fs.readFileSync(options.usageFile, 'utf8'));
        for (const k of ['A', 'B']) if (Array.isArray(saved[k].windows)) Object.assign(accounts[k], { windows: saved[k].windows, updated: saved[k].updated, email: saved[k].email || '' });
      } catch { /* first start */ }
    }
    function save() {
      if (!options.usageFile) return;
      const data = {};
      for (const k of ['A', 'B']) data[k] = { windows: accounts[k].windows, updated: accounts[k].updated, email: accounts[k].email };
      try { fs.writeFileSync(options.usageFile, JSON.stringify(data)); } catch { /* not important */ }
    }
    function merge(account, windows) {
      if (!windows.length) return;
      const a = accounts[account];
      for (const w of windows) {
        const at = a.windows.findIndex((x) => x.label.toLowerCase() === w.label.toLowerCase());
        if (at < 0) a.windows.push(w); else a.windows[at] = w;
      }
      a.updated = Date.now();
      a.note = '';
      save();
    }
    // Claude sends these during a run.
    function fromEvent(account, info) {
      const found = [];
      for (const [k, w] of Object.entries(info.unifiedWindows || {})) {
        if (WINDOW_LABELS[k] && typeof w.utilization === 'number') {
          found.push({ label: WINDOW_LABELS[k], percent: Math.round(w.utilization * 100), resetsAt: w.resetsAt });
        }
      }
      const label = WINDOW_LABELS[info.rateLimitType];
      if (label && (info.status === 'rejected' || !found.some((w) => w.label === label))) {
        const percent = info.status === 'rejected' ? 100 : typeof info.utilization === 'number' ? Math.round(info.utilization * 100) : null;
        if (percent !== null) {
          const w = { label, percent, resetsAt: info.resetsAt };
          const at = found.findIndex((x) => x.label === label);
          if (at < 0) found.push(w); else found[at] = w;
        }
      }
      merge(account, found);
    }
    async function signIn(account, onChild) {
      const s = JSON.parse(await quick(account, ['auth', 'status'], '', onChild));
      const a = accounts[account];
      if (a.email && a.email !== s.email) { a.windows = []; a.updated = 0; } // someone else signed in
      Object.assign(a, { signedIn: !!s.loggedIn, email: s.email || '', plan: s.subscriptionType || '' });
      if (!a.signedIn) { a.windows = []; a.updated = 0; a.note = ''; save(); }
      return a;
    }
    async function check(account) {
      const a = accounts[account];
      try {
        if (!(await signIn(account)).signedIn) return;
        if (usageCommandOk) {
          const r = JSON.parse(await quick(account, USAGE_ARGS, '/usage'));
          if (r.num_turns > 0) usageCommandOk = false; // this version sent it to the model: never ask again
          else {
            const w = parseUsage(r.result);
            if (w.length) { a.windows = []; merge(account, w); }
          }
        }
        if (!a.windows.length) a.note = 'Claude has not reported limits yet. They appear after the first run.';
      } catch (e) {
        a.note = /not found/.test(e.message) ? e.message : 'Could not check this account. Try "claude update".';
      }
    }
    async function refresh() {
      if (checking || (job && job.status === 'running')) return;
      checking = true;
      lastCheck = Date.now();
      try { await Promise.all([check('A'), check('B')]); } finally { checking = false; }
    }
    return {
      accounts, fromEvent, signIn, refresh,
      state: () => ({ A: accounts.A, B: accounts.B, checking }),
      refreshIfOld: () => { if (Date.now() - lastCheck > REFRESH_MS) refresh(); },
    };
  })();

  // ---------- past runs ----------

  const publicRun = (j) => { const { child, stopping, ...rest } = j; return rest; };
  const history = (() => {
    const dir = options.historyDir, KEEP = 100;
    const runs = new Map();
    const file = (id) => path.join(dir, `${id}.json`);
    if (dir) {
      fs.mkdirSync(dir, { recursive: true });
      for (const n of fs.readdirSync(dir)) {
        if (!/^[0-9a-f-]{36}\.json$/.test(n)) continue;
        try {
          const r = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'));
          if (r.id + '.json' !== n || !Array.isArray(r.steps)) continue;
          if (r.status === 'running') { // the app was closed or the computer stopped
            r.status = 'stopped';
            r.message = 'The app closed before this run finished. Files changed so far are still in the folder.';
            for (const s of r.steps) if (s.status === 'running') { s.status = 'failed'; s.ended = s.ended || s.started; }
          }
          runs.set(r.id, r);
        } catch { /* not a readable run */ }
      }
    }
    const newest = () => [...runs.values()].sort((a, b) => b.started - a.started);
    function remove(id) {
      if (!runs.delete(id) || !dir) return;
      fs.rmSync(file(id), { force: true });
    }
    function save(j) {
      const r = publicRun(j);
      runs.set(r.id, r);
      for (const old of newest().slice(KEEP)) remove(old.id);
      if (dir) try { fs.writeFileSync(file(r.id), JSON.stringify(r)); } catch { /* the run itself matters more */ }
    }
    return {
      save, remove,
      get: (id) => { const r = runs.get(id); if (!r) throw new Error('This run is no longer in the list.'); return r; },
      list: () => newest().map((r) => ({ id: r.id, title: projects.oneLine(r.task), status: r.status, started: r.started, cwd: r.cwd, chosen: !!r.chosen })),
    };
  })();

  // ---------- the job ----------

  function log(j, who, text) {
    text = String(text).trim();
    if (!text) return;
    j.log.push({ who, at: Date.now(), text: text.length > 1500 ? text.slice(0, 1500) + ' …' : text });
    if (j.log.length > 400) j.log.shift();
  }

  function limitMessage(account, info, text) {
    let when = '';
    if (info && info.resetsAt) when = ` It resets ${new Date(info.resetsAt * 1000).toLocaleString()}.`;
    else if (text) when = ` Claude said: ${text}`;
    return `Account ${account} has reached its usage limit, so the run stopped.${when} ` +
      'The app did not switch to the other account. Files changed so far are still in the folder.';
  }

  async function checkSignIn(j, account) {
    let a;
    try { a = await usage.signIn(account, (child) => { j.child = child; }); } catch (e) {
      if (j.stopping) throw new Stop('stopped', 'You stopped the run.');
      throw new Stop('error', e instanceof SyntaxError
        ? `Could not read the sign-in state of account ${account}. Try "claude update", then sign in again.` : `Could not start claude: ${e.message}`);
    }
    if (j.stopping) throw new Stop('stopped', 'You stopped the run.');
    if (!a.signedIn) throw new Stop('error', `Account ${account} is not signed in. Use its Sign in button first.`);
    log(j, 'app', `Account ${account}: signed in${a.email ? ' as ' + a.email : ''}`);
    return { email: a.email };
  }

  function runStep(j, account, args, prompt, step) {
    return new Promise((resolve, reject) => {
      // The effortless plugin picks the effort for this step and notes its choice in a log file.
      const effortLog = path.join(os.tmpdir(), `two-claudes-effort-${crypto.randomUUID()}.log`);
      const child = startClaude(account, [...args, '--plugin-dir', pluginDir], j.cwd,
        { CLAUDE_CODE_ENABLE_FUNCTION_HOOKS: '1', EFFORTLESS_LOG: effortLog });
      j.child = child;
      const readEffort = () => {
        if (step.effort) return;
        let text;
        try { text = fs.readFileSync(effortLog, 'utf8'); } catch { return; }
        const m = text.match(/ judged by \w+ in \d+ ms: \w+\/(\w+) \((.*?)\) for "/);
        if (!m) return;
        step.effort = m[1];
        log(j, 'app', `effortless picked ${m[1]} effort for this step${m[2] ? ` (${m[2]})` : ''}`);
      };
      let buffer = '', stderr = '', result = null, limitInfo = null, lastError = '', halt = null;
      const stop = (error) => { if (!halt) { halt = error; killTree(child); } };

      function onEvent(e) {
        if (e.type === 'system' && e.subtype === 'init') {
          if (e.apiKeySource && e.apiKeySource !== 'none') {
            stop(new Stop('error', `Account ${account} would use an API key (${e.apiKeySource}) instead of its subscription, so the run stopped. ` +
              `Sign in again and check for an apiKeyHelper or ANTHROPIC_API_KEY entry in Claude's settings files.`));
          }
        } else if (e.type === 'system' && e.subtype === 'api_retry') {
          log(j, 'app', `Connection problem on account ${account}. Claude is trying again (${e.attempt} of ${e.max_retries}).`);
        } else if (e.type === 'rate_limit_event') {
          const info = e.rate_limit_info || {};
          usage.fromEvent(account, info);
          // isUsingOverage: the plan limit is used up and paid extra usage has begun.
          if (info.status === 'rejected' || info.isUsingOverage) {
            limitInfo = info;
            stop(new Stop('limit', limitMessage(account, info)));
          } else if (info.status === 'allowed_warning') {
            log(j, 'app', `Account ${account} is getting close to its usage limit.`);
          }
        } else if (e.type === 'assistant') {
          readEffort();
          if (e.error) lastError = e.error;
          for (const b of (e.message && e.message.content) || []) {
            if (b.type === 'text') log(j, account, b.text);
            else if (b.type === 'tool_use') log(j, account, projects.describeTool(b));
          }
        } else if (e.type === 'result') {
          result = e;
          if (e.usage && e.usage.output_tokens) step.tokens = e.usage.output_tokens;
        }
      }

      function onLine(line) {
        if (!line.trim()) return;
        let e;
        try { e = JSON.parse(line); } catch { return log(j, account, line); }
        if (e && typeof e === 'object') onEvent(e);
      }

      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (d) => {
        const lines = (buffer + d).split('\n');
        buffer = lines.pop();
        lines.forEach(onLine);
      });
      child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
      child.stdin.on('error', () => {}); // claude may exit before reading everything
      child.stdin.end(prompt);
      child.on('error', (e) => reject(new Stop('error', `Could not start claude: ${e.message}`)));
      child.on('close', (code) => {
        onLine(buffer);
        readEffort();
        fs.rm(effortLog, { force: true }, () => {});
        if (code === 0 && !step.effort) log(j, 'app', 'effortless did not pick an effort for this step, so the usual one was used.');
        if (j.stopping) return reject(new Stop('stopped', 'You stopped the run. Files changed so far are still in the folder.'));
        if (halt) return reject(halt);
        const text = String((result && result.result) || '');
        if (code === 0 && result && !result.is_error) return resolve({ text, session: result.session_id });

        // Only failed runs are searched for limit wording, so a task about "usage limits" is safe.
        const detail = [text, stderr.trim()].filter(Boolean).join('\n') || (result && result.subtype) || `exit code ${code}`;
        const temporary = /not your usage limit/i.test(detail);
        if (!temporary && /hit your .*limit|usage limit|limit reached/i.test(detail)) {
          return reject(new Stop('limit', limitMessage(account, limitInfo, detail)));
        }
        if (/not logged in|\/login|authentication_failed/i.test(detail + ' ' + lastError)) {
          return reject(new Stop('error', `Account ${account} needs to sign in again. Use its Sign in button.\n${detail}`));
        }
        if (/unknown option/i.test(detail)) {
          return reject(new Stop('error', `Your Claude Code version is too old for this app. Run "claude update".\n${detail}`));
        }
        reject(new Stop('error', `Account ${account} stopped with an error:\n${detail}`));
      });
    });
  }

  async function runJob(j) {
    const step = async (n, account, args, prompt) => {
      if (j.stopping) throw new Stop('stopped', 'You stopped the run.');
      const s = j.steps[n];
      s.status = 'running';
      s.started = Date.now();
      try {
        const r = await runStep(j, account, args, prompt, s);
        s.status = 'done';
        return r;
      } catch (e) {
        s.status = e.status === 'limit' ? 'limit' : 'failed';
        throw e;
      } finally { s.ended = Date.now(); }
    };
    let before, end;
    try {
      const a = await checkSignIn(j, 'A');
      const b = await checkSignIn(j, 'B');
      if (a.email && a.email === b.email) log(j, 'app', 'Note: A and B are signed in with the same email address.');

      before = snapshot(j.cwd);
      const build = await step(0, 'A', BUILDER_ARGS, buildPrompt(j.task));
      j.result = build.text;

      const review = await step(1, 'B', REVIEWER_ARGS, reviewPrompt(j.task, build.text, changes(before, snapshot(j.cwd))));
      j.review = review.text;

      if (/^\W*VERDICT:\s*NO ISSUES\W*$/im.test(review.text.trim().split('\n').pop())) {
        j.steps[2].status = 'skipped';
        j.message = 'Finished. B found nothing to fix.';
      } else {
        if (!/^[0-9a-f-]{36}$/i.test(build.session || '')) throw new Stop('error', 'Claude did not return a session id, so A could not continue.');
        const fix = await step(2, 'A', [...BUILDER_ARGS, '--resume', build.session], fixPrompt(review.text));
        j.result = fix.text;
        j.message = 'Finished. A has answered the review. The fixes themselves were not reviewed again.';
      }
      end = 'done';
    } catch (e) {
      end = e.status || 'error';
      j.message = e.message;
    } finally {
      j.child = null;
      if (before) j.files = changes(before, snapshot(j.cwd)).slice(0, 500);
      j.status = end;
      j.ended = Date.now();
      history.save(j);
      if (options.onEnd) options.onEnd(publicRun(j));
      usage.refresh();
    }
  }

  function newJob(body) {
    const task = typeof body.task === 'string' ? body.task.trim() : '';
    if (!task) throw new Error('Type a task first.');
    let cwd = typeof body.folder === 'string' ? body.folder.trim().replace(/^"(.*)"$/, '$1') : '';
    if (cwd) {
      if (!path.isAbsolute(cwd)) throw new Error('Give the full folder path, for example C:\\Projects\\my-app');
      cwd = path.resolve(cwd);
      if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error('That project folder does not exist.');
      const rel = path.relative(cwd, os.homedir());
      if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
        throw new Error('Pick a project folder, not your whole user folder or drive. A can edit everything inside it.');
      }
    } else {
      const stamp = new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-');
      cwd = path.join(options.runsDir, `${stamp}-${crypto.randomBytes(2).toString('hex')}`);
      fs.mkdirSync(cwd, { recursive: true });
    }
    return {
      id: crypto.randomUUID(), started: Date.now(), chosen: !!(body.folder && body.folder.trim()), status: 'running', message: '', task, cwd, log: [], result: '', review: '', files: [], child: null, stopping: false,
      steps: [
        { name: 'Build', account: 'A', status: 'waiting' },
        { name: 'Review', account: 'B', status: 'waiting' },
        { name: 'Fix', account: 'A', status: 'waiting' },
      ],
    };
  }

  function state() {
    usage.refreshIfOld();
    return {
      demo: !!options.demo, now: Date.now(), usage: usage.state(),
      run: job ? { ...publicRun(job), stopping: job.stopping } : null, runs: history.list(),
    };
  }
  function removeRun(id) {
    if (job && job.id === id) {
      if (job.status === 'running') throw new Error('Stop the run first.');
      job = null;
    }
    history.remove(id);
  }
  function run(body) {
    if (job && job.status === 'running') throw new Error('A run is already in progress.');
    job = newJob(body || {});
    history.save(job);
    runJob(job);
  }
  function stop() {
    if (job && job.status === 'running') { job.stopping = true; killTree(job.child); }
  }
  function shutdown() {
    if (job) job.stopping = true;
    for (const c of children) killTree(c);
  }
  // What a terminal window needs to open Claude Code as this account.
  function terminal(account, chat) {
    if (chat && !/^[0-9a-f-]{36}$/i.test(chat)) throw new Error('Unknown chat.');
    return { file: findClaude(), args: chat ? ['--resume', chat] : [], env: childEnv(account) };
  }

  // ---------- projects: those Claude Code keeps here, and those the person added ----------

  const saved = createSaved(options.savedFile);
  async function listProjects(account) {
    const here = await projects.listProjects(dirOf(account));
    const added = saved.list(account).map((p) => {
      const match = here.find((x) => sameFolder(x.folder, p.folder));
      return { ...p, chatsIn: match ? match.id : '', chats: match ? match.chats : 0, at: match ? match.at : 0 };
    });
    const shown = new Set(added.map((p) => p.chatsIn));
    return [...added, ...here.filter((p) => !shown.has(p.id))];
  }
  async function getProject(account, id) {
    const dir = dirOf(account);
    if (typeof id !== 'string' || !id.startsWith('saved-')) return { ...await projects.getProject(dir, id), chatsIn: id };
    const p = saved.get(account, id);
    const { chatsIn } = (await listProjects(account)).find((x) => x.id === id);
    return { ...p, chatsIn, list: chatsIn ? (await projects.getProject(dir, chatsIn)).list : [] };
  }
  return {
    state, run, stop, shutdown, removeRun, terminal, refreshUsage: usage.refresh, getRun: history.get,
    projects: (account) => { dirOf(account); return listProjects(account); },
    project: getProject,
    addProject: (account, what) => { dirOf(account); return saved.add(account, what); },
    removeProject: saved.remove, projectLink: saved.link,
    chat: (account, id, chat) => projects.getChat(dirOf(account), id, chat),
  };
}

module.exports = { createEngine, parseUsage, accountDir };
