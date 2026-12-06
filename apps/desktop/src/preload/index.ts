import { contextBridge, ipcRenderer } from 'electron';
import type { Connector } from '../contract.ts';

const connector: Connector = {
  state: () => ipcRenderer.invoke('connector:state'),
  settings: (settings) => ipcRenderer.invoke('connector:settings', settings),
  pair: (code) => ipcRenderer.invoke('connector:pair', code),
  discover: () => ipcRenderer.invoke('connector:discover'),
  authorise: (names) => ipcRenderer.invoke('connector:authorise', names),
  sync: () => ipcRenderer.invoke('connector:sync'),
  export: (input) => ipcRenderer.invoke('connector:export', input),
  logout: () => ipcRenderer.invoke('connector:logout'),
};
contextBridge.exposeInMainWorld('connector', connector);
