const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('collab', {
  getConfig: () => ipcRenderer.invoke('getConfig'),
  saveConfig: (c) => ipcRenderer.invoke('saveConfig', c),
  pickFolder: () => ipcRenderer.invoke('pickFolder'),
  pickFL: () => ipcRenderer.invoke('pickFL'),
  action: (name, args) => ipcRenderer.invoke('action', name, args),
  getPreview: (id, n) => ipcRenderer.invoke('getPreview', id, n),
  onState: (fn) => ipcRenderer.on('state', (e, s) => fn(s)),
  // Go Live
  wsSend: (msg) => ipcRenderer.invoke('wsSend', msg),
  onLive: (fn) => ipcRenderer.on('live', (e, m) => fn(m)),
  onFollow: (fn) => ipcRenderer.on('follow', (e, m) => fn(m)),
  liveAudio: (on) => ipcRenderer.invoke('liveAudio', on),
  onPcm: (fn) => ipcRenderer.on('pcm', (e, chunk) => fn(chunk)),
  getSources: () => ipcRenderer.invoke('getSources'),
  selectSource: (id, systemAudio) => ipcRenderer.invoke('selectSource', id, systemAudio),
});
