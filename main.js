const { app, BrowserWindow, ipcMain, screen } = require("electron");
const path = require("path");
const fs = require("fs");

// Matches the 800x800 goo-layer SVG. The window is invisible (transparent, click-through
// outside the ring), but nothing can render past its edges, so it must be big enough for
// the expanded panel (160 * 1.28) + max drag reach (130) + bubble and glow (~40).
const WIN_SIZE = 800;
const HALF_WIN = WIN_SIZE / 2;
const LEGACY_HALF_WIN = 280; // Window was 560px before; old saves stored its top-left

let mainWindow = null;
let savePosTimer = null;
let hitTestTimer = null;
let hitRadius = 160 + 82 + 2; // Circle radius + drag reach (+ tiny margin)
let isDragging = false;
let lastIgnore = false;

function getStatePath() {
  return path.join(app.getPath("userData"), "window-state.json");
}

function loadWindowPos() {
  try {
    const raw = fs.readFileSync(getStatePath(), "utf8");
    const parsed = JSON.parse(raw);
    // Position is saved as the panel's center so it survives window size changes
    let cx = parsed.cx;
    let cy = parsed.cy;
    if (typeof cx !== "number" && typeof parsed.x === "number" && typeof parsed.y === "number") {
      cx = parsed.x + LEGACY_HALF_WIN;
      cy = parsed.y + LEGACY_HALF_WIN;
    }
    if (Number.isFinite(cx) && Number.isFinite(cy)) {
      // Only restore if the panel's center lands comfortably on some display
      const visible = screen.getAllDisplays().some((d) => {
        const b = d.workArea;
        return cx > b.x + 40 && cx < b.x + b.width - 40 && cy > b.y + 40 && cy < b.y + b.height - 40;
      });
      if (visible) return { x: Math.round(cx - HALF_WIN), y: Math.round(cy - HALF_WIN) };
    }
  } catch {
    // Ignore missing or invalid state file
  }
  return null;
}

function saveWindowPos(x, y) {
  try {
    const state = { cx: Math.round(x + HALF_WIN), cy: Math.round(y + HALF_WIN) };
    fs.writeFileSync(getStatePath(), JSON.stringify(state), "utf8");
  } catch {
    // Ignore write errors
  }
}

function scheduleSavePos() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  clearTimeout(savePosTimer);
  savePosTimer = setTimeout(() => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const [x, y] = mainWindow.getPosition();
    saveWindowPos(x, y);
  }, 200);
}

function startHitTesting() {
  clearInterval(hitTestTimer);
  hitTestTimer = setInterval(() => {
    if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isMinimized()) return;

    const pt = screen.getCursorScreenPoint();
    const [wx, wy] = mainWindow.getPosition();
    const dist = Math.hypot(pt.x - (wx + HALF_WIN), pt.y - (wy + HALF_WIN));
    const shouldIgnore = !isDragging && dist > hitRadius;

    if (shouldIgnore !== lastIgnore) {
      lastIgnore = shouldIgnore;
      // forward: true keeps mousemove events flowing so the bubble can dissolve
      mainWindow.setIgnoreMouseEvents(shouldIgnore, shouldIgnore ? { forward: true } : undefined);
    }
  }, 16);
}

function createWindow() {
  const savedPos = loadWindowPos();
  const winOpts = {
    width: WIN_SIZE,
    height: WIN_SIZE,
    transparent: true,
    frame: false,
    // Note: do NOT set thickFrame: false — on Windows it makes a white title bar appear on blur.
    hasShadow: false,
    resizable: false,
    maximizable: false,
    alwaysOnTop: false,
    backgroundColor: "#00000000",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  };

  if (savedPos) {
    winOpts.x = savedPos.x;
    winOpts.y = savedPos.y;
  }

  mainWindow = new BrowserWindow(winOpts);
  mainWindow.loadFile("index.html");
  mainWindow.setIgnoreMouseEvents(false);
  lastIgnore = false;
  // Let clicks outside the panel + drag ring fall through to whatever is behind
  startHitTesting();

  mainWindow.on("move", scheduleSavePos);

  // Windows bug workaround: after a minimize/restore, losing focus makes Windows paint a
  // white title bar into the transparent window. A 1px resize nudge forces it to repaint clean.
  mainWindow.on("blur", () => {
    setTimeout(() => {
      if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isMinimized() || !mainWindow.isVisible()) return;
      const b = mainWindow.getBounds();
      mainWindow.setBounds({ x: b.x, y: b.y, width: WIN_SIZE + 1, height: WIN_SIZE + 1 });
      mainWindow.setBounds({ x: b.x, y: b.y, width: WIN_SIZE, height: WIN_SIZE });
    }, 30);
  });

  mainWindow.on("restore", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("window-restored");
    }
  });

  mainWindow.on("close", () => {
    clearInterval(hitTestTimer);
    if (mainWindow && !mainWindow.isDestroyed()) {
      const [x, y] = mainWindow.getPosition();
      saveWindowPos(x, y);
    }
  });

  mainWindow.on("closed", () => {
    clearInterval(hitTestTimer);
    mainWindow = null;
  });
}

ipcMain.on("set-hit-state", (_event, nextRadius, nextDragging) => {
  if (typeof nextRadius === "number" && Number.isFinite(nextRadius)) {
    hitRadius = nextRadius;
  }
  isDragging = Boolean(nextDragging);
  if (isDragging && mainWindow && !mainWindow.isDestroyed() && lastIgnore) {
    lastIgnore = false;
    mainWindow.setIgnoreMouseEvents(false);
  }
});

ipcMain.on("set-window-pos", (_event, x, y) => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  // setBounds (not setPosition) avoids the window slowly growing under fractional DPI scaling
  mainWindow.setBounds({ x: Math.round(x), y: Math.round(y), width: WIN_SIZE, height: WIN_SIZE });
});

ipcMain.handle("get-window-pos", () => {
  if (!mainWindow || mainWindow.isDestroyed()) return [0, 0];
  return mainWindow.getPosition();
});

ipcMain.on("window-action", (_event, action) => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (action === "close") {
    mainWindow.close();
  } else if (action === "minimize") {
    mainWindow.minimize();
  }
});

app.whenReady().then(createWindow);

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
