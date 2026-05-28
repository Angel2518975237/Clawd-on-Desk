const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("hovercardAPI", {
  onUpdate: (callback) => ipcRenderer.on("hovercard-update", (_, data) => callback(data)),
  resize: (height) => ipcRenderer.send("hovercard-resize", height),
});
