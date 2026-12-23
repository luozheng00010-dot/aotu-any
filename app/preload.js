const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('hubApi', {
  getDebugPort: () => ipcRenderer.invoke('app:debug-port'),
  assistant: {
    send: request => ipcRenderer.invoke('canvas-ai:send', request),
    pages: port => ipcRenderer.invoke('canvas-ai:pages', port),
    reset: () => ipcRenderer.invoke('canvas-ai:reset'),
    onEvent(callback) {
      const listener = (_, event) => callback(event);
      ipcRenderer.on('canvas-ai:event', listener);
      return () => ipcRenderer.removeListener('canvas-ai:event', listener);
    }
  },
  actionEditor: {
    status: () => ipcRenderer.invoke('action-editor:status'),
    productColumns: () => ipcRenderer.invoke('action-editor:product-columns'),
    choosePath: (input) => ipcRenderer.invoke('action-editor:choose-path', input || {}),
    run: (flow) => ipcRenderer.invoke('action-editor:run', flow || {}),
    stop: () => ipcRenderer.invoke('action-editor:stop'),
    listFlows: () => ipcRenderer.invoke('action-editor:list-flows'),
    loadTemplate: input => ipcRenderer.invoke('action-editor:load-template',input),
    saveTemplate: input => ipcRenderer.invoke('action-editor:save-template',input),
    listShops: () => ipcRenderer.invoke('action-editor:list-shops'),
    loadPreferences: () => ipcRenderer.invoke('action-editor:load-preferences'),
    savePreferences: input => ipcRenderer.invoke('action-editor:save-preferences', input),
    createShop: input => ipcRenderer.invoke('action-editor:create-shop', input || {}),
    deleteShop: input => ipcRenderer.invoke('action-editor:delete-shop', input || {}),
    saveFlow: (input) => ipcRenderer.invoke('action-editor:save-flow', input || {}),
    loadFlow: (name) => ipcRenderer.invoke('action-editor:load-flow', name || ''),
    deleteFlow: (name) => ipcRenderer.invoke('action-editor:delete-flow', name || ''),
    getHistory: () => ipcRenderer.invoke('action-editor:get-history'),
    clearHistory: () => ipcRenderer.invoke('action-editor:clear-history'),
    exportFlow: (name) => ipcRenderer.invoke('action-editor:export-flow', name || ''),
    importFlow: () => ipcRenderer.invoke('action-editor:import-flow'),
    mouseTrackStart: () => ipcRenderer.invoke('action-editor:mouse-track-start'),
    mouseTrackStop: () => ipcRenderer.invoke('action-editor:mouse-track-stop'),
    webCaptureStart: (input) => ipcRenderer.invoke('action-editor:web-capture-start', input || {}),
    webCaptureStop: () => ipcRenderer.invoke('action-editor:web-capture-stop'),
    webLaunch: (input) => ipcRenderer.invoke('action-editor:web-launch', input || {}),
    webProbe: (input) => ipcRenderer.invoke('action-editor:web-probe', input || {}),
    webFlash: (input) => ipcRenderer.invoke('action-editor:web-flash', input || {}),
    excelPick: () => ipcRenderer.invoke('action-editor:excel-pick'),
    templatePick: () => ipcRenderer.invoke('action-editor:template-pick'),
    webListPages: (input) => ipcRenderer.invoke('action-editor:web-list-pages', input || {}),
    windowList: (input) => ipcRenderer.invoke('action-editor:window-list', input || {}),
    storeGeometry: () => ipcRenderer.invoke('action-editor:store-geometry'),
    excelSheets: () => ipcRenderer.invoke('action-editor:excel-sheets'),
    onEvent: (callback) => {
      const listener = (_event, data) => callback(data || {});
      ipcRenderer.on('action-editor:event', listener);
      return () => ipcRenderer.removeListener('action-editor:event', listener);
    }
  }
});
