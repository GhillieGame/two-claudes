'use strict';
// Projects the person added to an account's list: a name, and a claude.ai link, a folder or both.
// claude.ai offers no way for other apps to read a project, so only the link is kept.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Only links to a project on claude.ai are kept, so nothing else can be opened from the list.
function projectLink(text) {
  let u;
  try { u = new URL(text); } catch { /* said below */ }
  const m = u && u.origin === 'https://claude.ai' && u.pathname.match(/^\/(?:code\/)?project\/[\w-]+/);
  if (!m) throw new Error('That is not a link to a claude.ai project. Open the project in your browser and copy the address, for example https://claude.ai/code/project/…');
  return u.origin + m[0];
}
const sameFolder = (a, b) => {
  const plain = (f) => (process.platform === 'win32' ? path.resolve(f).toLowerCase() : path.resolve(f));
  return !!a && !!b && plain(a) === plain(b);
};

function createSaved(file) {
  let items = [];
  if (file && fs.existsSync(file)) {
    try { items = JSON.parse(fs.readFileSync(file, 'utf8')).filter((p) => p && typeof p.id === 'string' && typeof p.name === 'string'); } catch {
      try { fs.renameSync(file, file + '.unreadable'); } catch { /* start with an empty list */ }
    }
  }
  function store(next) {
    if (file) {
      fs.writeFileSync(file + '.new', JSON.stringify(next, null, 2));
      fs.renameSync(file + '.new', file);
    }
    items = next;
  }
  function add(account, { name, link, folder }) {
    const text = (v) => (typeof v === 'string' ? v.trim() : '');
    folder = text(folder).replace(/^"(.*)"$/, '$1');
    link = text(link) && projectLink(text(link));
    if (!link && !folder) throw new Error('Paste a claude.ai project link, choose a folder, or both.');
    if (folder) {
      if (!path.isAbsolute(folder) || !fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory()) throw new Error('That folder does not exist. Give the full path, or use Browse.');
      folder = path.resolve(folder);
    }
    name = text(name).slice(0, 100) || (folder && path.basename(folder));
    if (!name) throw new Error('Give the project a name.');
    const twin = items.find((p) => p.account === account && ((link && p.link === link) || sameFolder(p.folder, folder)));
    if (twin) throw new Error(`This is already in the list as "${twin.name}". Remove that one first to change it.`);
    const item = { id: 'saved-' + crypto.randomUUID(), account, name, link, folder, added: Date.now() };
    store([...items, item]);
    return item.id;
  }
  function get(account, id) {
    const p = items.find((x) => x.account === account && x.id === id);
    if (!p) throw new Error('This project is no longer in the list.');
    return p;
  }
  return {
    add, get,
    list: (account) => items.filter((p) => p.account === account),
    remove: (account, id) => { get(account, id); store(items.filter((p) => p.id !== id)); },
    link: (account, id) => { const p = get(account, id); if (!p.link) throw new Error('This project has no claude.ai link.'); return projectLink(p.link); },
  };
}
module.exports = { createSaved, sameFolder };
