// The preload of the PDF spike: the two calls the page has, as the app's preload would have them for the Files pane.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("spike", {
  asset: (kind, name) => ipcRenderer.invoke("spike:asset", kind, name),
  memory: () => ipcRenderer.invoke("spike:memory"),
  pdf: (name) => ipcRenderer.invoke("spike:pdf", name),
});
