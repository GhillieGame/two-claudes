'use strict';
const { app, BrowserWindow, Menu, Notification, dialog, ipcMain, nativeTheme, screen, shell } = require('electron');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { createEngine } = require('./engine');
const { createUpdater } = require('./updater');

const DEMO = process.argv.includes('--demo');
let win, engine, updater;

// Opens login-a.bat or login-b.bat in its own window. The person signs in there.
function openLogin(account) {
  if (process.platform !== 'win32') throw new Error('Sign-in windows only open on Windows.');
  const dir = app.isPackaged ? process.resourcesPath : __dirname;
  const file = path.join(dir, account === 'B' ? 'login-b.bat' : 'login-a.bat');
  spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"start "Sign in" "${file}""`],
    { windowsVerbatimArguments: true, windowsHide: true }).on('error', () => {});
}

// Opens Claude Code in its own window, signed in as the chosen account.
function openTerminal({ account, folder, chat }) {
  if (process.platform !== 'win32') throw new Error('Claude Code windows only open on Windows.');
  const t = engine.terminal(account, chat);
  const line = [`"${t.file}"`, ...t.args].join(' ');
  spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"start "Claude Code, account ${account}" ${line}"`],
    { cwd: existingFolder(folder), env: t.env, windowsVerbatimArguments: true, windowsHide: true }).on('error', () => {});
}
// Only folders are ever opened, so nothing can be started this way.
function existingFolder(folder) {
  if (typeof folder !== 'string' || !path.isAbsolute(folder) || !fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error('That folder no longer exists.');
  }
  return folder;
}

const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
let settings = { theme: 'system' };
function saveSettings(change) {
  settings = { ...settings, ...change };
  try { fs.writeFileSync(settingsFile(), JSON.stringify(settings)); } catch { /* not important */ }
}
// The last size and place, unless that screen is gone.
function lastPlace() {
  const b = settings.bounds;
  if (!b || ![b.x, b.y, b.width, b.height].every(Number.isInteger)) return {};
  const seen = screen.getAllDisplays().some(({ workArea: w }) => b.x + b.width > w.x + 80 && b.x < w.x + w.width - 80 && b.y >= w.y - 10 && b.y < w.y + w.height - 80);
  return seen ? b : {};
}
function tellWhenDone(run) {
  if (!win || win.isDestroyed() || win.isFocused() || run.message.startsWith('You stopped') || !Notification.isSupported()) return;
  const title = { done: 'Run finished', limit: 'Usage limit reached' }[run.status] || 'Run stopped';
  const n = new Notification({ title, body: run.message.slice(0, 200) });
  n.on('click', () => { if (win.isMinimized()) win.restore(); win.focus(); });
  n.show();
}

const actions = {
  state: () => ({ ...engine.state(), app: updater.state(), theme: settings.theme }),
  run: (body) => engine.run(body),
  stop: () => engine.stop(),
  getRun: (id) => engine.getRun(id),
  removeRun: (id) => engine.removeRun(id),
  refresh: () => { engine.refreshUsage(); },
  projects: (account) => engine.projects(account),
  project: ({ account, id }) => engine.project(account, id),
  chat: ({ account, id, chat }) => engine.chat(account, id, chat),
  addProject: ({ account, ...what }) => engine.addProject(account, what),
  removeProject: ({ account, id }) => engine.removeProject(account, id),
  // The window gives an id, never an address. Opens in the person's own browser.
  openProjectLink: ({ account, id }) => shell.openExternal(engine.projectLink(account, id)),
  terminal: (what) => openTerminal(what),
  theme: (theme) => {
    if (!['system', 'light', 'dark'].includes(theme)) throw new Error('Unknown theme.');
    nativeTheme.themeSource = theme;
    saveSettings({ theme });
  },
  checkUpdate: () => { updater.check(); },
  installUpdate: () => {
    const r = engine.state().run;
    if (r && r.status === 'running') throw new Error('Wait for the run to finish, or stop it, before updating.');
    updater.install();
  },
  login: (account) => openLogin(account),
  openFolder: (folder) => shell.openPath(existingFolder(folder)),
  pickFolder: async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
    return r.canceled ? '' : r.filePaths[0];
  },
};

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  app.whenReady().then(() => {
    app.setAppUserModelId('local.two-claudes'); // lets Windows show notifications
    try { settings = { ...settings, ...JSON.parse(fs.readFileSync(settingsFile(), 'utf8')) }; } catch { /* first start */ }
    if (['light', 'dark'].includes(settings.theme)) nativeTheme.themeSource = settings.theme;
    // Test mode keeps its made-up projects and runs apart from the real ones.
    const demoHome = path.join(app.getPath('temp'), 'two-claudes-test-mode');
    engine = createEngine({
      demo: DEMO,
      home: DEMO ? demoHome : null,
      historyDir: path.join(DEMO ? demoHome : app.getPath('userData'), 'runs'),
      savedFile: path.join(DEMO ? demoHome : app.getPath('userData'), 'projects.json'),
      onEnd: tellWhenDone,
      pluginDir: app.isPackaged ? path.join(process.resourcesPath, 'effortless') : null,
      standIn: app.isPackaged ? path.join(process.resourcesPath, 'fake-claude.js') : null,
      runsDir: DEMO ? path.join(demoHome, 'folders') : path.join(app.getPath('documents'), 'Two Claudes'),
      usageFile: DEMO ? null : path.join(app.getPath('userData'), 'usage.json'),
    });
    updater = createUpdater({ app, enabled: app.isPackaged && !DEMO });
    Menu.setApplicationMenu(null);
    ipcMain.handle('app', async (event, name, arg) => {
      if (event.sender !== win.webContents || !Object.hasOwn(actions, name)) return { error: 'Not allowed.' };
      try { return { value: await actions[name](arg) }; } catch (e) { return { error: e.message }; }
    });
    win = new BrowserWindow({
      width: 1180, height: 800, ...lastPlace(), minWidth: 820, minHeight: 560, title: 'Two Claudes', show: false,
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#262624' : '#faf9f5',
      webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    win.once('ready-to-show', () => win.show());
    // The window only ever shows index.html.
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e) => e.preventDefault());
    win.on('close', (e) => {
      const r = engine.state().run;
      if (r && r.status === 'running') {
        const choice = dialog.showMessageBoxSync(win, {
          type: 'question', buttons: ['Stop and close', 'Keep running'], defaultId: 1, cancelId: 1,
          message: 'A run is still in progress.', detail: 'Closing the app stops it. Files changed so far are kept.',
        });
        if (choice !== 0) return e.preventDefault();
      }
      saveSettings({ bounds: win.getNormalBounds() });
    });
    win.loadFile('index.html');
  });
  app.on('window-all-closed', () => app.quit());
  app.on('will-quit', () => { if (engine) engine.shutdown(); });
}
