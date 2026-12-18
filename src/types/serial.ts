export type ParityType = 'none' | 'even' | 'odd';
export type StopBitsType = 1 | 2;
export type DataBitsType = 7 | 8;
export type FlowControlType = 'none' | 'hardware';
export type LineEndingType = 'none' | 'cr' | 'lf' | 'crlf';

export type TransportKind = 'simulator' | 'webserial' | 'electron' | 'websocket';
export type SimulatorProfile =
  | 'rs485-modbus'
  | 'modbus-relay'
  | 'bfi-pico2w'
  | 'vt100-shell'
  | 'telemetry-stream'
  | 'loopback';

export interface SerialPortConfig {
  portPath: string;
  baudRate: number;
  dataBits: DataBitsType;
  parity: ParityType;
  stopBits: StopBitsType;
  flowControl: FlowControlType;
  passiveMode: boolean;
  rs485DeControl: boolean;
}

export interface PortDescriptor {
  id: string;
  label: string;
  manufacturer?: string;
  transport: TransportKind;
  simulatorProfile?: SimulatorProfile;
  wsUrl?: string;
}

export type FrameDirection = 'TX' | 'RX' | 'BUS' | 'SYS';

export interface SerialFrame {
  id: string;
  timestamp: number; // epoch ms
  deltaMs: number;   // time since previous frame
  direction: FrameDirection;
  bytes: number[];   // raw byte array 0..255
  text: string;      // printable representation
  busNode?: string;  // e.g. "Master -> Node 0x01" in RS-485 passive sniff
  decodedHint?: string; // e.g. "Modbus FC03 Read Regs (CRC OK)"
}

export type TerminalViewMode = 'packet' | 'raw' | 'vt100' | 'plotter' | 'modbus';

export interface MacroItem {
  id: string;
  name: string;
  category: string;
  format: 'hex' | 'ascii';
  payload: string;
  lineEnding: LineEndingType;
  appendModbusCrc: boolean;
  repeatIntervalMs: number; // 0 = single shot
  description?: string;
}

export interface SavedSession {
  id: string;
  name: string;
  savedAt: number;
  config: SerialPortConfig;
  frames: SerialFrame[];
  notes?: string;
}

export interface TestScript {
  id: string;
  name: string;
  description: string;
  code: string;
  updatedAt: number;
}

export interface ScriptLogEntry {
  id: string;
  timestamp: number;
  level: 'info' | 'pass' | 'fail' | 'tx' | 'rx' | 'error';
  message: string;
}

export type ScriptRunStatus = 'idle' | 'running' | 'passed' | 'failed' | 'aborted';

export interface ElectronSerialBridge {
  isDevMode?: () => Promise<boolean>;
  listPorts: () => Promise<Array<{ path: string; manufacturer?: string; serialNumber?: string }>>;
  openPort: (config: SerialPortConfig) => Promise<{ ok: boolean; error?: string }>;
  closePort: () => Promise<void>;
  writeBytes: (bytes: number[]) => Promise<{ ok: boolean; error?: string }>;
  setSignals: (signals: { rts?: boolean; dtr?: boolean }) => Promise<void>;
  onData: (callback: (bytes: number[]) => void) => () => void;
  onError: (callback: (err: string) => void) => () => void;
  onClose: (callback: () => void) => () => void;
}

declare global {
  interface Window {
    electronSerial?: ElectronSerialBridge;
  }
}
