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
});
