'use strict';
const { app, BrowserWindow, Menu, dialog, ipcMain, shell } = require('electron');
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

const actions = {
  state: () => ({ ...engine.state(), app: updater.state() }),
  run: (body) => engine.run(body),
  stop: () => engine.stop(),
  refresh: () => { engine.refreshUsage(); },
  checkUpdate: () => { updater.check(); },
  installUpdate: () => {
    const r = engine.state().run;
    if (r && r.status === 'running') throw new Error('Wait for the run to finish, or stop it, before updating.');
    updater.install();
  },
  login: (account) => openLogin(account),
  openFolder: () => { const r = engine.state().run; if (r) return shell.openPath(r.cwd); },
  pickFolder: async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
    return r.canceled ? '' : r.filePaths[0];
  },
};

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  app.whenReady().then(() => {
    engine = createEngine({
      demo: DEMO,
      pluginDir: app.isPackaged ? path.join(process.resourcesPath, 'effortless') : null,
      standIn: app.isPackaged ? path.join(process.resourcesPath, 'fake-claude.js') : null,
      runsDir: path.join(app.getPath('documents'), 'Two Claudes'),
      usageFile: DEMO ? null : path.join(app.getPath('userData'), 'usage.json'),
    });
    updater = createUpdater({ app, enabled: app.isPackaged && !DEMO });
    Menu.setApplicationMenu(null);
    ipcMain.handle('app', async (event, name, arg) => {
      if (event.sender !== win.webContents || !Object.hasOwn(actions, name)) return { error: 'Not allowed.' };
      try { return { value: await actions[name](arg) }; } catch (e) { return { error: e.message }; }
    });
    win = new BrowserWindow({
      width: 1180, height: 800, minWidth: 860, minHeight: 600, title: 'Two Claudes', show: false,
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
        if (choice !== 0) e.preventDefault();
      }
    });
    win.loadFile('index.html');
  });
  app.on('window-all-closed', () => app.quit());
  app.on('will-quit', () => { if (engine) engine.shutdown(); });
}
