const { app, BrowserWindow, shell, globalShortcut, ipcMain } = require('electron');
const { spawn, execSync } = require('child_process');
const path = require('path');
const net = require('net');
const http = require('http');

let expressProcess = null;
let viteProcess = null;
let mainWindow = null;

const EXPRESS_PORT = 3000;
const VITE_PORT = 5173;

// ─── Kill a port synchronously before we start anything ─────────────────────
function killPortSync(port) {
  try {
    execSync(`npx kill-port ${port}`, { stdio: 'ignore', timeout: 5000 });
  } catch { /* port might already be free */ }
}

// ─── Wait for a port to become free (not busy) ───────────────────────────────
function waitForPortFree(port, retries = 10) {
  return new Promise((resolve) => {
    const check = (remaining) => {
      const s = new net.Socket();
      s.once('connect', () => { s.destroy(); if (remaining > 0) setTimeout(() => check(remaining - 1), 300); else resolve(); });
      s.once('error', () => { s.destroy(); resolve(); }); // port is free
      s.setTimeout(300, () => { s.destroy(); resolve(); });
      s.connect(port, '127.0.0.1');
    };
    check(retries);
  });
}

// ─── HTTP readiness check ────────────────────────────────────────────────────
function isServerUp(port) {
  return new Promise((resolve) => {
    const req = http.get(`http://localhost:${port}`, () => { resolve(true); req.destroy(); });
    req.on('error', () => resolve(false));
    req.setTimeout(1000, () => { req.destroy(); resolve(false); });
  });
}

function waitForServer(port, retries = 60) {
  return new Promise((resolve, reject) => {
    const attempt = async (n) => {
      if (await isServerUp(port)) return resolve();
      if (n <= 0) return reject(new Error(`Port ${port} not ready`));
      setTimeout(() => attempt(n - 1), 500);
    };
    attempt(retries);
  });
}

async function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 600,
    title: 'Automation Hub',
    backgroundColor: '#08091a',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.cjs'),
    },
  });
  mainWindow.setMenuBarVisibility(false);

  ipcMain.removeAllListeners('toggle-devtools');
  ipcMain.on('toggle-devtools', () => mainWindow?.webContents.toggleDevTools());
  globalShortcut.register('F12', () => mainWindow?.webContents.toggleDevTools());
  globalShortcut.register('CommandOrControl+Shift+I', () => mainWindow?.webContents.toggleDevTools());

  // ── Splash screen ────────────────────────────────────────────────────────────
  mainWindow.loadURL(`data:text/html,
    <style>
      body{background:#08091a;color:#5b8cff;font-family:sans-serif;
           display:flex;align-items:center;justify-content:center;height:100vh;flex-direction:column;gap:1rem}
      .dot{width:48px;height:48px;border-radius:50%;background:linear-gradient(135deg,#5b8cff,#a78bfa);
           animation:pulse 1s ease-in-out infinite alternate}
      @keyframes pulse{from{transform:scale(1);opacity:.8}to{transform:scale(1.1);opacity:1}}
    </style>
    <div class="dot"></div><p>Starting Automation Hub...</p>
  `);

  const isDev = !app.isPackaged;

  // ── Kill stale processes SYNCHRONOUSLY before spawning new ones ──────────
  console.log('[Electron] Clearing ports...');
  killPortSync(EXPRESS_PORT);
  if (isDev) killPortSync(VITE_PORT);

  // Wait briefly for ports to actually free up
  await waitForPortFree(EXPRESS_PORT);
  if (isDev) await waitForPortFree(VITE_PORT);
  console.log('[Electron] Ports cleared.');

  // ── Start Express ────────────────────────────────────────────────────────
  console.log('[Electron] Starting Express...');
  expressProcess = spawn('node', [path.join(__dirname, 'index.js')], {
    stdio: 'inherit',
    env: { ...process.env, PORT: String(EXPRESS_PORT) },
    shell: false,
  });

  // ── Start Vite (dev only) ────────────────────────────────────────────────
  if (isDev) {
    console.log('[Electron] Starting Vite on port', VITE_PORT, '...');
    const frontendDir = path.join(__dirname, 'desktop-frontend');
    // Use cmd /c on Windows to avoid shell deprecation warning
    viteProcess = spawn(
      process.platform === 'win32' ? 'cmd' : 'sh',
      process.platform === 'win32'
        ? ['/c', `npx vite --port ${VITE_PORT} --strictPort`]
        : ['-c', `npx vite --port ${VITE_PORT} --strictPort`],
      { stdio: 'inherit', cwd: frontendDir }
    );
  }

  // ── Wait for servers ─────────────────────────────────────────────────────
  try { await waitForServer(EXPRESS_PORT); console.log('[Electron] Express ready.'); }
  catch { console.error('[Electron] Express failed to start.'); }

  let targetURL = `http://localhost:${EXPRESS_PORT}`;

  if (isDev) {
    try {
      await waitForServer(VITE_PORT);
      targetURL = `http://localhost:${VITE_PORT}`;
      console.log('[Electron] Vite ready — loading dev server.');
    } catch {
      console.log('[Electron] Vite not ready, falling back to Express.');
    }
  }

  try { await mainWindow.loadURL(targetURL); }
  catch (err) { console.error('[Electron] Failed to load:', err.message); }

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://accounts.google.com/')) return { action: 'allow' };
    shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.webContents.on('did-fail-load', (event, code, desc, url) => {
    if (code === -3) return;
    mainWindow.loadURL(`data:text/html,
      <style>body{background:#08091a;color:#f87171;font-family:sans-serif;display:flex;
        flex-direction:column;align-items:center;justify-content:center;height:100vh;gap:.75rem;text-align:center}</style>
      <h2>⚠ Can't connect</h2><p>Error ${code}: ${desc}</p>
      <small style="color:#7c8db5">${url}</small>
      <small style="color:#7c8db5;margin-top:.5rem">Press F12 to open DevTools</small>
    `);
  });
}

app.whenReady().then(createWindow);
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('before-quit', () => {
  globalShortcut.unregisterAll();
  if (expressProcess) { expressProcess.kill(); expressProcess = null; }
  if (viteProcess)    { viteProcess.kill();    viteProcess = null; }
});
