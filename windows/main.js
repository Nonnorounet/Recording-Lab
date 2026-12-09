// Recording Lab for Windows: an Electron window around ../web (copied into ./web at build time).
const { app, BrowserWindow, protocol, net, session, ipcMain, dialog, nativeTheme, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');

const WEB = path.join(__dirname, 'web');
protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
]);

const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
const readSettings = () => { try { return JSON.parse(fs.readFileSync(settingsFile(), 'utf8')); } catch { return {}; } };
const writeSettings = s => { try { fs.writeFileSync(settingsFile(), JSON.stringify(s)); } catch {} };

// Google Drive for desktop mounts a drive letter with "My Drive" (or "Mon Drive") inside.
function driveFolder() {
  const names = ['My Drive', 'Mon Drive', 'Mon disque'];
  for (const L of 'GHIJKLMNOPQRSTUVWXYZDEF') for (const n of names) {
    const p = `${L}:\\${n}`;
    try { if (fs.statSync(p).isDirectory()) return p; } catch {}
  }
  const legacy = path.join(app.getPath('home'), 'Google Drive');
  try { if (fs.statSync(legacy).isDirectory()) return legacy; } catch {}
  return null;
}

function createWindow() {
  const win = new BrowserWindow({
    width: 520, height: 940, minWidth: 380, minHeight: 600,
    title: 'Recording Lab',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0c0c0d' : '#d9dadc',
    autoHideMenuBar: true,
    icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true },
  });
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\//.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('app://')) { e.preventDefault(); if (/^https:\/\//.test(url)) shell.openExternal(url); } });
  win.loadURL('app://lab/index.html');
}

app.whenReady().then(() => {
  protocol.handle('app', req => {
    const rel = decodeURIComponent(new URL(req.url).pathname).replace(/^\/+/, '');
    const file = path.normalize(path.join(WEB, rel));
    if (!file.startsWith(WEB)) return new Response('Not found', { status: 404 });
    return net.fetch(pathToFileURL(file).toString());
  });
  // Microphone (DJI Mic 2 receiver or any USB/Bluetooth input) for this app only.
  session.defaultSession.setPermissionRequestHandler((wc, perm, cb) => cb(perm === 'media'));
  session.defaultSession.setPermissionCheckHandler((wc, perm) => perm === 'media');

  ipcMain.handle('save-file', async (e, { name, data, toDrive }) => {
    const s = readSettings();
    const drive = toDrive ? driveFolder() : null;
    const dir = toDrive ? (drive || s.lastDir || app.getPath('documents')) : (s.lastDir || app.getPath('documents'));
    const ext = path.extname(name).slice(1).toLowerCase();
    const r = await dialog.showSaveDialog(BrowserWindow.fromWebContents(e.sender), {
      title: toDrive ? (drive ? 'Save to Google Drive' : 'Google Drive folder not found — choose where to save') : 'Save recording',
      defaultPath: path.join(dir, name),
      filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
    });
    if (r.canceled || !r.filePath) return null;
    await fs.promises.writeFile(r.filePath, Buffer.from(data));
    if (!toDrive) { s.lastDir = path.dirname(r.filePath); writeSettings(s); }
    return r.filePath;
  });

  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => app.quit());
