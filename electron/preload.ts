import { contextBridge, ipcRenderer } from 'electron';

interface SerialPortConfig {
  portPath: string;
  baudRate: number;
  dataBits: 7 | 8;
  parity: 'none' | 'even' | 'odd';
  stopBits: 1 | 2;
  flowControl: 'none' | 'hardware';
  passiveMode: boolean;
  rs485DeControl: boolean;
}

const bridge = {
  isDevMode: () => ipcRenderer.invoke('app:isDev'),
  listPorts: () => ipcRenderer.invoke('serial:list'),
  openPort: (config: SerialPortConfig) => ipcRenderer.invoke('serial:open', config),
  closePort: () => ipcRenderer.invoke('serial:close'),
  writeBytes: (bytes: number[]) => ipcRenderer.invoke('serial:write', bytes),
  setSignals: (signals: { rts?: boolean; dtr?: boolean }) => ipcRenderer.invoke('serial:signals', signals),
  onData: (callback: (bytes: number[]) => void) => {
    const handler = (_event: unknown, bytes: number[]) => callback(bytes);
    ipcRenderer.on('serial:data', handler);
    return () => ipcRenderer.removeListener('serial:data', handler);
  },
  onError: (callback: (err: string) => void) => {
    const handler = (_event: unknown, err: string) => callback(err);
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
