'use strict';
/*
 * MacCleaner — preload bridge. The only desktop superpowers the page gets:
 *  - turning a dropped File into an absolute path (browsers hide this),
 *  - resolving a dropped file to a scannable folder,
 *  - receiving "scan this path" pushes (dock drops, CLI args, tray actions).
 * Everything else keeps flowing through the normal localhost HTTP API.
 */
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('treemapDesktop', {
  /** Absolute path for a File object from a drag-and-drop event. */
  getPathForFile(file) {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return '';
    }
  },
  /** Given any dropped path, returns the folder to scan (parent for files). */
  resolveScanPath(p) {
    return ipcRenderer.invoke('treemap:resolve-scan-path', p);
  },
  /** Fires when the OS hands the app a folder (dock drop, second launch, tray). */
  onScanPath(callback) {
    ipcRenderer.on('treemap:scan-path', (_event, p) => callback(p));
  },
  /** Fires when the tray asks the renderer to switch views (e.g. 'fans'). */
  onNavigateView(callback) {
    ipcRenderer.on('treemap:navigate-view', (_event, view) => callback(view));
  },
  /** Menu-bar panel buttons: 'open' | 'quit' | 'close' | a view name. */
  panelAction(name) {
    ipcRenderer.send('panel:action', String(name));
  },
  /** Auto-fetch-updates preference (Preferences → General). */
  getAutoUpdates() {
    return ipcRenderer.invoke('updates:get');
  },
  setAutoUpdates(on) {
    ipcRenderer.send('updates:set', on === true);
  },
  /** In-app self-update popup: status, manual check, download, quit-and-install. */
  getUpdateState() {
    return ipcRenderer.invoke('updates:status');
  },
  checkForUpdates() {
    return ipcRenderer.invoke('updates:check');
  },
  downloadUpdate() {
    return ipcRenderer.invoke('updates:download');
  },
  installUpdate() {
    return ipcRenderer.invoke('updates:install');
  },
  skipUpdateVersion(version) {
    return ipcRenderer.invoke('updates:skip', typeof version === 'string' ? version : '');
  },
  openUpdateRelease() {
    return ipcRenderer.invoke('updates:open-release');
  },
  onUpdateState(callback) {
    ipcRenderer.on('updates:state', (_event, state) => callback(state));
  },
  onOpenUpdateModal(callback) {
    ipcRenderer.on('updates:open', () => callback());
  },
});
