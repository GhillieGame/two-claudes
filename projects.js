'use strict';
// Reads the projects and chats Claude Code keeps on this computer for one account
// (<config folder>/projects). Read-only, and never touches the sign-in files.
const fs = require('fs/promises');
const path = require('path');

const HEAD = 256 * 1024, TAIL = 64 * 1024, WHOLE = 6 * 1024 * 1024;
const CHAT = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const AUTO_FOLDER = /^\d{4}(-\d\d){5}-[0-9a-f]{4}$/; // made by this app when no folder is given

async function readPart(file, start, length) {
  const h = await fs.open(file, 'r');
  try {
    const { bytesRead, buffer } = await h.read(Buffer.alloc(length), 0, length, start);
    return buffer.toString('utf8', 0, bytesRead);
  } finally { await h.close(); }
}
const parse = (text) => text.split('\n').flatMap((l) => { try { const e = JSON.parse(l); return e && typeof e === 'object' ? [e] : []; } catch { return []; } });

function describeTool(block) {
  const i = block.input || {};
  const target = i.file_path || i.path || i.pattern || i.command || i.description || '';
  return `[${block.name}] ${target}`;
}

// The app wraps a task in instructions for each step. Show the task itself.
function plainPrompt(text) {
  const task = () => text.slice(text.indexOf('\nTASK:\n') + 7);
  if (text.startsWith('Do the following task. Work only inside')) return task().trim();
  if (text.startsWith('Another developer has just worked on the task')) return 'Review: ' + task().split('\n\nFILES CHANGED:\n')[0].trim();
  if (text.startsWith('A reviewer checked your work')) return 'Fix what the review found:\n\n' + text.slice(text.indexOf('\nREVIEW:\n') + 9).trim();
  return text.trim();
}
function promptOf(e) {
  if (e.type !== 'user' || e.isMeta || e.isSidechain || !e.message) return '';
  const c = e.message.content;
  const text = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b) => b.type === 'text').map((b) => b.text).join('\n') : '';
  return /^\s*<[a-z-]+>/.test(text) ? '' : plainPrompt(text); // tags: notes from Claude Code, not typed
}
const oneLine = (s, n = 90) => { const l = s.replace(/\s+/g, ' ').trim(); return l.length > n ? l.slice(0, n - 1).trimEnd() + '…' : l; };

function titleOf(events) {
  let made = '', first = '';
  for (const e of events) {
    if (e.type === 'custom-title' && e.customTitle) return oneLine(e.customTitle);
    if (e.type === 'ai-title' && e.aiTitle) made = e.aiTitle;
    if (e.type === 'summary' && e.summary && !made) made = e.summary;
    if (!first) first = promptOf(e);
  }
  return oneLine(made || first) || 'Untitled chat';
}

async function chatFiles(dir) {
  const names = (await fs.readdir(dir).catch(() => [])).filter((n) => n.endsWith('.jsonl') && CHAT.test(n.slice(0, -6)));
  const files = await Promise.all(names.map(async (n) => {
    const s = await fs.stat(path.join(dir, n)).catch(() => null);
    return s && s.size ? { id: n.slice(0, -6), file: path.join(dir, n), at: s.mtimeMs, size: s.size } : null;
  }));
  return files.filter(Boolean).sort((a, b) => b.at - a.at);
}
async function eventsAtEnds(f) {
  const head = await readPart(f.file, 0, HEAD);
  return parse(f.size > HEAD ? head + '\n' + await readPart(f.file, Math.max(HEAD, f.size - TAIL), TAIL) : head);
}
// Ids come from the window, so they may only name a folder directly inside "projects".
function projectDir(configDir, id) {
  if (typeof id !== 'string' || !/^[\w.-]+$/.test(id) || /^\.+$/.test(id)) throw new Error('Unknown project.');
  return path.join(configDir, 'projects', id);
}

async function describe(configDir, id) {
  const files = await chatFiles(projectDir(configDir, id));
  if (!files.length) return null;
  const events = await eventsAtEnds(files[0]).catch(() => []);
  const folder = (events.find((e) => typeof e.cwd === 'string') || {}).cwd || '';
  let name = folder.split(/[\\/]/).filter(Boolean).pop() || id;
  if (AUTO_FOLDER.test(name)) name = titleOf(await eventsAtEnds(files[files.length - 1]).catch(() => [])).replace(/^Review: /, '');
  return { id, name, folder, chats: files.length, at: files[0].at };
}
async function listProjects(configDir) {
  const dirs = await fs.readdir(path.join(configDir, 'projects'), { withFileTypes: true }).catch(() => []);
  const out = [];
  for (const d of dirs) if (d.isDirectory()) { const p = await describe(configDir, d.name).catch(() => null); if (p) out.push(p); }
  return out.sort((a, b) => b.at - a.at);
}
async function getProject(configDir, id) {
  const project = await describe(configDir, id);
  if (!project) throw new Error('This project has no chats any more.');
  const files = (await chatFiles(projectDir(configDir, id))).slice(0, 200);
  const list = [];
  for (const f of files) list.push({ id: f.id, at: f.at, title: titleOf(await eventsAtEnds(f).catch(() => [])) });
  return { ...project, list };
}
async function getChat(configDir, id, chat) {
  if (!CHAT.test(chat)) throw new Error('Unknown chat.');
  const file = path.join(projectDir(configDir, id), `${chat}.jsonl`);
  const s = await fs.stat(file).catch(() => null);
  if (!s) throw new Error('This chat no longer exists.');
  const events = parse(await readPart(file, Math.max(0, s.size - WHOLE), Math.min(s.size, WHOLE)));
  const messages = [];
  for (const e of events) {
    const at = Date.parse(e.timestamp) || 0;
    const said = promptOf(e);
    if (said) messages.push({ who: 'you', at, text: said });
    if (e.type !== 'assistant' || e.isSidechain || !e.message || !Array.isArray(e.message.content)) continue;
    for (const b of e.message.content) {
      if (b.type === 'text' && b.text.trim()) messages.push({ who: 'claude', at, text: b.text });
      else if (b.type === 'tool_use') {
        const last = messages[messages.length - 1];
        const line = describeTool(b).slice(0, 300);
        if (last && last.who === 'tools') last.lines.push(line); else messages.push({ who: 'tools', at, lines: [line] });
      }
    }
  }
  return { id: chat, title: titleOf(events), at: s.mtimeMs, cut: s.size > WHOLE || messages.length > 500, messages: messages.slice(-500) };
}

module.exports = { listProjects, getProject, getChat, describeTool, oneLine };
