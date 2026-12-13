/**
 * Electron Main Process Entry Point for Baudelaire
 *
 * Packages required for native Electron desktop packaging:
 *   npm install electron serialport
 *
 * This process manages native OS serial ports (RS-232, USB-UART, RS-485 adapters)
 * and enforces hardware RTS/DE control for Passive RS-485 Bus Monitoring.
 */
import { app, BrowserWindow, ipcMain, Menu } from 'electron';
import fs from 'fs';
import path from 'path';

// Dynamic import type placeholder for serialport in desktop builds
type SerialPortInstance = {
  isOpen: boolean;
  open: (cb: (err?: Error | null) => void) => void;
  close: (cb: (err?: Error | null) => void) => void;
  write: (data: Buffer, cb: (err?: Error | null) => void) => void;
  set: (options: { rts?: boolean; dtr?: boolean }, cb?: (err?: Error | null) => void) => void;
  on: (event: string, listener: (...args: unknown[]) => void) => void;
};

let mainWindow: BrowserWindow | null = null;
let activePort: SerialPortInstance | null = null;
let isPassiveMode = false;

const isDevMode =
  process.argv.includes('--dev') ||
  process.env.BAUDELAIRE_DEV === '1' ||
  Boolean(process.env.VITE_DEV_SERVER_URL);

app.setName('Baudelaire');

function createWindow() {
  const iconPath = path.join(__dirname, 'icon.png');
  mainWindow = new BrowserWindow({
    title: 'Baudelaire',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    width: 1440,
    height: 900,
    minWidth: 1100,
    minHeight: 700,
    backgroundColor: '#0B0F17',
    autoHideMenuBar: true,
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.removeMenu();
  mainWindow.setMenuBarVisibility(false);

  if (process.env.VITE_DEV_SERVER_URL) {
    mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL);
  } else {
    mainWindow.loadFile(path.join(__dirname, '../dist/index.html'));
  }
}

app.whenReady().then(() => {
  Menu.setApplicationMenu(null);
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (activePort?.isOpen) {
    activePort.close(() => {});
  }
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

interface OpenPortPayload {
  portPath: string;
  baudRate: number;
  dataBits: 7 | 8;
  parity: 'none' | 'even' | 'odd';
  stopBits: 1 | 2;
  flowControl: 'none' | 'hardware';
  passiveMode: boolean;
  rs485DeControl: boolean;
}

ipcMain.handle('app:isDev', () => isDevMode);

ipcMain.handle('serial:list', async () => {
  const { SerialPort } = await import('serialport');
  const ports = await SerialPort.list();
  return ports.map((p: { path: string; manufacturer?: string; serialNumber?: string }) => ({
    path: p.path,
    manufacturer: p.manufacturer,
    serialNumber: p.serialNumber,
  }));
});

ipcMain.handle('serial:open', async (_event: unknown, config: OpenPortPayload) => {
  const { SerialPort } = await import('serialport');

  if (activePort?.isOpen) {
    await new Promise<void>((resolve) => activePort?.close(() => resolve()));
  }

  isPassiveMode = Boolean(config.passiveMode);

  return new Promise((resolve) => {
    const port = new SerialPort({
      path: config.portPath,
      baudRate: config.baudRate,
      dataBits: config.dataBits,
      parity: config.parity,
      stopBits: config.stopBits,
      rtscts: config.flowControl === 'hardware',
      autoOpen: false,
    }) as unknown as SerialPortInstance;

    port.open((err) => {
      if (err) {
        resolve({ ok: false, error: err.message });
        return;
      }

      activePort = port;

      // For RS-485 half-duplex transceivers using RTS as Driver Enable (DE),
      // keep RTS de-asserted in passive listen mode so bus transceiver stays in RX.
      if (config.passiveMode || config.rs485DeControl) {
        port.set({ rts: false, dtr: true });
      }

      port.on('data', (chunk: unknown) => {
        const buf = chunk as Buffer;
        mainWindow?.webContents.send('serial:data', Array.from(buf));
      });

      port.on('error', (portErr: unknown) => {
        const message = portErr instanceof Error ? portErr.message : String(portErr);
        mainWindow?.webContents.send('serial:error', message);
      });

      port.on('close', () => {
        activePort = null;
        mainWindow?.webContents.send('serial:close');
      });

      resolve({ ok: true });
    });
  });
});

ipcMain.handle('serial:close', async () => {
  if (!activePort?.isOpen) return;
  await new Promise<void>((resolve) => activePort?.close(() => resolve()));
  activePort = null;
});

ipcMain.handle('serial:write', async (_event: unknown, bytes: number[]) => {
  if (isPassiveMode) {
    return { ok: false, error: 'Transmit blocked: Passive RS-485 listen mode is active.' };
  }
  if (!activePort?.isOpen) {
    return { ok: false, error: 'Serial port is not open.' };
  }

  return new Promise((resolve) => {
    activePort!.write(Buffer.from(bytes), (err) => {
      if (err) {
        resolve({ ok: false, error: err.message });
      } else {
        resolve({ ok: true });
      }
    });
  });
});

ipcMain.handle('serial:signals', async (_event: unknown, signals: { rts?: boolean; dtr?: boolean }) => {
  if (!activePort?.isOpen) return;
  activePort.set(signals);
});
