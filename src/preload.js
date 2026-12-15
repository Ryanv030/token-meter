'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('tokenMeter', {
  getState: () => ipcRenderer.invoke('state:get'),
  onState: (fn) => ipcRenderer.on('state', (_e, state) => fn(state)),
  refresh: () => ipcRenderer.invoke('refresh'),
  grokSignIn: () => ipcRenderer.invoke('grok:sign-in'),
  grokCancel: () => ipcRenderer.invoke('grok:cancel'),
  grokSignOut: () => ipcRenderer.invoke('grok:sign-out'),
  openSignInPage: () => ipcRenderer.invoke('grok:open-page'),
  addMachine: (host, node, users) => ipcRenderer.invoke('machines:add', String(host || ''), node ? String(node) : null, String(users || '')),
  removeMachine: (host) => ipcRenderer.invoke('machines:remove', String(host || '')),
});
