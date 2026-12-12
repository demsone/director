// Director desktop app: a native window around the same app the web version serves.
import { app, BrowserWindow, Menu, shell, nativeTheme } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = 4747;
const HOST = `http://127.0.0.1:${PORT}`;

app.setName('Director');
nativeTheme.themeSource = 'dark';

if (!app.requestSingleInstanceLock()) app.quit();

let win = null;
let baseUrl = HOST;
let serverReady = false;
const pendingFiles = [];

// Files opened with Director (Lightroom: Photo → Edit In → Director, or Finder → Open With) open in
// Retouch. A file can arrive before Director has started; it waits until the server is up.
async function openInRetouch(file) {
  if (!serverReady) { pendingFiles.push(file); return; }
  try {
    const res = await fetch(`${baseUrl}/api/retouch/open`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: file }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `could not open ${file}`);
    const url = `${baseUrl}/retouch/${data.id}`;
    if (!win) createWindow(url); else { win.loadURL(url); if (win.isMinimized()) win.restore(); win.show(); win.focus(); }
    app.focus({ steal: true });
  } catch (e) {
    const { dialog } = await import('electron');
    dialog.showErrorBox('Director could not open the photo', String(e.message || e));
  }
}
app.on('open-file', (event, file) => { event.preventDefault(); openInRetouch(file); });

async function alreadyRunning() {
  try {
    const res = await fetch(`${HOST}/api/settings`, { signal: AbortSignal.timeout(800) });
    return res.ok;
  } catch {
    return false;
  }
}

async function ensureServer() {
  // If the web version is already running, share it; both use the same data either way.
  if (await alreadyRunning()) return;
  const { startServer } = await import(path.join(here, '..', 'server', 'index.js'));
  try {
    await startServer({ port: PORT });
  } catch (e) {
    if (e.code !== 'EADDRINUSE') throw e;
    // Another program holds the usual port: run on any free one.
    const server = await startServer({ port: 0 });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  }
}

function createWindow(url = baseUrl) {
  win = new BrowserWindow({
    width: 1512,
    height: 980,
    minWidth: 1024,
    minHeight: 680,
    title: 'Director',
    backgroundColor: '#171717',
    show: false,
    webPreferences: { contextIsolation: true, sandbox: true },
  });
  win.once('ready-to-show', () => win.show());
  // Pinch and ⌘+/⌘−/⌘0 belong to the photo viewer, not to zooming the whole window.
  win.webContents.setVisualZoomLevelLimits(1, 1);
  // Links to other sites open in the normal browser, not inside Director.
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(baseUrl)) { e.preventDefault(); shell.openExternal(url); }
  });
  win.loadURL(url);
  // Test hook: DIRECTOR_CAPTURE=/path.png saves a screenshot of the window once loaded.
  if (process.env.DIRECTOR_CAPTURE) {
    win.webContents.once('did-finish-load', () => setTimeout(async () => {
      const img = await win.webContents.capturePage();
      (await import('node:fs')).writeFileSync(process.env.DIRECTOR_CAPTURE, img.toPNG());
    }, 2500));
  }
  win.on('closed', () => { win = null; });
}

app.on('second-instance', () => {
  if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
});

// The standard menus, without View → Zoom In / Zoom Out / Actual Size, whose shortcuts
// (⌘+ ⌘− ⌘0) Retouch uses to zoom the photo.
function setMenu() {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { role: 'appMenu' },
    { role: 'fileMenu' },
    { role: 'editMenu' },
    { label: 'View', submenu: [{ role: 'reload' }, { role: 'forceReload' }, { role: 'toggleDevTools' }, { type: 'separator' }, { role: 'togglefullscreen' }] },
    { role: 'windowMenu' },
  ]));
}

app.whenReady().then(async () => {
  setMenu();
  try {
    await ensureServer();
  } catch (e) {
    const { dialog } = await import('electron');
    dialog.showErrorBox('Director could not start', String(e.message || e));
    app.quit();
    return;
  }
  serverReady = true;
  if (pendingFiles.length) {
    // Opened by Lightroom (or Finder) with a file: go straight to it.
    for (const f of pendingFiles.splice(0)) await openInRetouch(f);
    if (!win) createWindow();
  } else createWindow();
  app.on('activate', () => { if (!win) createWindow(); });
});

app.on('window-all-closed', () => app.quit());
