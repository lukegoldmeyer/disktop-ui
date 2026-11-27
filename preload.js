const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("electronAPI", {
  isElectron: true,
  setHitState: (hitRadius, isDragging) => ipcRenderer.send("set-hit-state", hitRadius, isDragging),
  setWindowPos: (x, y) => ipcRenderer.send("set-window-pos", x, y),
  getWindowPos: () => ipcRenderer.invoke("get-window-pos"),
  windowAction: (action) => ipcRenderer.send("window-action", action),
  onWindowRestored: (cb) => ipcRenderer.on("window-restored", () => cb()),
});
