// Exposes the small host API that web/index.html looks for (window.electronHost).
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('electronHost', {
  saveFile: (name, data, toDrive) => ipcRenderer.invoke('save-file', { name, data, toDrive: !!toDrive }),
});
