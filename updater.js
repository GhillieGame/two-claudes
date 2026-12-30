'use strict';
// Looks for a newer release on GitHub and downloads it. It is installed only when
// the person presses the button. Downloads are checked against the release's SHA-512.
const CHECK_MS = 4 * 60 * 60 * 1000;

function createUpdater({ app, enabled }) {
  const state = { version: app.getVersion(), status: 'idle', next: '', percent: 0 };
  if (!enabled) return { state: () => state, check: () => {}, install: () => {} };

  const { autoUpdater } = require('electron-updater');
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.logger = null;
  autoUpdater.on('checking-for-update', () => { state.status = 'checking'; });
  autoUpdater.on('update-not-available', () => { state.status = 'latest'; });
  autoUpdater.on('update-available', (i) => { Object.assign(state, { status: 'downloading', next: i.version, percent: 0 }); });
  autoUpdater.on('download-progress', (p) => { state.percent = Math.round(p.percent); });
  autoUpdater.on('update-downloaded', (i) => { Object.assign(state, { status: 'ready', next: i.version }); });
  autoUpdater.on('error', () => { state.status = 'failed'; });

  function check() {
    if (['checking', 'downloading', 'ready'].includes(state.status)) return;
    autoUpdater.checkForUpdates().catch(() => { state.status = 'failed'; });
  }
  check();
  setInterval(check, CHECK_MS);
  return {
    state: () => state,
    check,
    install: () => { if (state.status === 'ready') autoUpdater.quitAndInstall(true, true); }, // silent, then reopen
  };
}
module.exports = { createUpdater };
