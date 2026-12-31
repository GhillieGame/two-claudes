'use strict';
// Stand-in for the claude command. Prints the same kinds of lines as
// "claude -p --output-format stream-json --verbose" but contacts nothing.
// Put one of these words in the task to try a case:
//   [clean] [limit-a] [limit-b] [limit-text-b] [extra-usage-b] [api-key-a] [error-a] [slow] [no-effort]
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
const configDir = process.env.CLAUDE_CONFIG_DIR || '';
const who = configDir.endsWith('.claude-b') ? 'b' : 'a';
const record = (o) => process.env.FAKE_LOG && fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ who, args, configDir, ...o }) + '\n');
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

if (args[0] === 'auth') {
  const loggedIn = process.env.FAKE_SIGNED_OUT !== who;
  console.log(JSON.stringify({ loggedIn, email: loggedIn ? `stand-in-${who}@example.com` : undefined, subscriptionType: loggedIn ? 'max' : undefined }));
  process.exit(loggedIn ? 0 : 1);
}

(async () => {
  const prompt = fs.readFileSync(0, 'utf8');
  if (prompt.trim() === '/usage') {
    record({ event: 'usage' });
    const p = who === 'a' ? [38, 61] : [82, 94];
    return out({ type: 'result', subtype: 'success', is_error: false, num_turns: 0, result: process.env.FAKE_NO_LIMITS ? 'Estimated cost: $0.0000'
      : `You are currently using your subscription to power your Claude Code usage\n\nCurrent session: ${p[0]}% used · resets Jan 1, 3pm (UTC)\nCurrent week (all models): ${p[1]}% used · resets Jan 4, 9am (UTC)` });
  }
  const has = (word) => prompt.includes(`[${word}]`);
  const pause = Number(process.env.FAKE_DELAY || 1200);
  const session_id = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : '11111111-2222-4333-8444-55555555555' + (who === 'a' ? 'a' : 'b');
  record({
    event: 'start', at: Date.now(), cwd: process.cwd(), prompt,
    leaked: Object.keys(process.env).filter((k) => /^(ANTHROPIC_(API_KEY|AUTH_TOKEN|BASE_URL)|TYPESAFE_API_KEY|JEV_URL|CLAUDE_CODE_OAUTH_TOKEN)$/i.test(k)),
  });
  // Keeps the chat where Claude Code would, so projects can be shown in test mode.
  const chatDir = path.join(configDir, 'projects', process.cwd().replace(/[^A-Za-z0-9]/g, '-'));
  fs.mkdirSync(chatDir, { recursive: true });
  const keep = (type, content) => fs.appendFileSync(path.join(chatDir, `${session_id}.jsonl`),
    JSON.stringify({ type, message: { role: type, content }, cwd: process.cwd(), timestamp: new Date().toISOString(), sessionId: session_id }) + '\n');
  keep('user', prompt);
  const say = (text) => keep('assistant', [{ type: 'text', text }]) || out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] }, session_id });
  const tool = (name, input) => keep('assistant', [{ type: 'tool_use', name, input }]) || out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name, input }] }, session_id });
  const finish = (result, is_error = false) => {
    out({ type: 'result', subtype: 'success', is_error, result, session_id, num_turns: 1, usage: { output_tokens: 1234 } });
    record({ event: 'end', at: Date.now() });
    process.exitCode = is_error ? 1 : 0;
  };
  const rate = (info) => out({ type: 'rate_limit_event', rate_limit_info: { rateLimitType: 'five_hour', resetsAt: 1893456000, ...info } });

  out({ type: 'system', subtype: 'init', session_id, tools: [], apiKeySource: has(`api-key-${who}`) ? 'user' : 'none' });
  if (process.env.EFFORTLESS_LOG && args.includes('--plugin-dir') && !has('no-effort')) {
    fs.writeFileSync(process.env.EFFORTLESS_LOG, `2026-01-01T00:00:00.000Z judged by haiku in 14 ms: opus/${who === 'a' ? 'medium' : 'high'} (stand-in choice) for "x"\n`);
  }
  await wait(pause);
  if (has('slow')) await wait(60000);
  if (has(`limit-${who}`)) { rate({ status: 'rejected' }); await wait(60000); }
  if (has(`extra-usage-${who}`)) { rate({ status: 'rejected', overageStatus: 'allowed', isUsingOverage: true }); await wait(60000); }
  if (has(`limit-text-${who}`)) return finish("You've hit your session limit · resets 3pm", true);
  if (has(`error-${who}`)) return finish('API Error: 500 stand-in failure', true);
  rate({ status: 'allowed', overageStatus: 'rejected', isUsingOverage: false, unifiedWindows: { five_hour: { utilization: 0.44, resetsAt: 1893456000 }, seven_day: { utilization: 0.62, resetsAt: 1893456000 } } });

  if (who === 'b') {
    tool('Read', { file_path: 'hello.txt' });
    await wait(pause);
    const text = has('clean') ? 'I read hello.txt and found no problems.\n\nVERDICT: NO ISSUES'
      : 'hello.txt: the greeting has no full stop. Add one.\n\nVERDICT: ISSUES';
    say(text);
    return finish(text);
  }
  const fixing = args.includes('--resume');
  tool(fixing ? 'Edit' : 'Write', { file_path: 'hello.txt' });
  fs.writeFileSync(path.join(process.cwd(), 'hello.txt'), fixing ? 'Hello from the stand-in, fixed.\n' : 'Hello from the stand-in\n');
  await wait(pause);
  const text = fixing ? 'Added the missing full stop to hello.txt.' : 'Created hello.txt. This task mentions usage limit reached, which is only text.';
  say(text);
  finish(text);
})();
