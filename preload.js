'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('twoClaudes', { call: (name, arg) => ipcRenderer.invoke('app', name, arg) });
