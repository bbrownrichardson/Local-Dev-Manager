const { BrowserWindow, shell } = require('electron');
const path = require('path');

let mainWindow = null;

function isWebUrl(url) {
  try { const u = new URL(url); return u.protocol === 'http:' || u.protocol === 'https:'; }
  catch (_) { return false; }
}

/**
 * Create the main application window.
 * @returns {BrowserWindow} The created window
 */
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1100, height: 750, minWidth: 800, minHeight: 550,
    titleBarStyle: 'hiddenInset', backgroundColor: '#0f0f0f',
    webPreferences: {
      preload: path.join(__dirname, '..', '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  mainWindow.loadFile('index.html');

  // Never open Electron child windows (they would inherit our preload and
  // its window.api). Web links go to the user's default browser instead.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isWebUrl(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  // Block navigating the app window away from index.html (link clicks,
  // dropped files, etc.).
  mainWindow.webContents.on('will-navigate', (e, url) => {
    if (url === mainWindow.webContents.getURL()) return;
    e.preventDefault();
    if (isWebUrl(url)) shell.openExternal(url);
  });
  return mainWindow;
}

/**
 * Get the current main window instance.
 * @returns {BrowserWindow|null}
 */
function getMainWindow() {
  return mainWindow;
}

/**
 * Set the main window reference (used after creation in main.js).
 * @param {BrowserWindow} win
 */
function setMainWindow(win) {
  mainWindow = win;
}

module.exports = { createWindow, getMainWindow, setMainWindow };
