import { contextBridge, ipcRenderer } from 'electron';
import type { ElectronSerialBridge, SerialPortConfig } from '../src/types/serial';

const bridge: ElectronSerialBridge = {
  listPorts: () => ipcRenderer.invoke('serial:list'),
  openPort: (config: SerialPortConfig) => ipcRenderer.invoke('serial:open', config),
  closePort: () => ipcRenderer.invoke('serial:close'),
  writeBytes: (bytes: number[]) => ipcRenderer.invoke('serial:write', bytes),
  setSignals: (signals: { rts?: boolean; dtr?: boolean }) => ipcRenderer.invoke('serial:signals', signals),
  onData: (callback: (bytes: number[]) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, bytes: number[]) => callback(bytes);
    ipcRenderer.on('serial:data', handler);
    return () => ipcRenderer.removeListener('serial:data', handler);
  },
  onError: (callback: (err: string) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, err: string) => callback(err);
    ipcRenderer.on('serial:error', handler);
    return () => ipcRenderer.removeListener('serial:error', handler);
  },
  onClose: (callback: () => void) => {
    const handler = () => callback();
    ipcRenderer.on('serial:close', handler);
    return () => ipcRenderer.removeListener('serial:close', handler);
  },
};

contextBridge.exposeInMainWorld('electronSerial', bridge);
