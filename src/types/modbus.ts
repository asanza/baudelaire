export type ModbusTableType = 'holding' | 'input' | 'coil' | 'discrete';

export type ModbusValueFormat =
  | 'uint16'
  | 'int16'
  | 'uint32'
  | 'int32'
  | 'float32'
  | 'enum'
  | 'bitfield'
  | 'bool'
  | 'bool_array'
  | 'hex'
  | 'ascii';

export type ModbusWordOrder = 'ABCD' | 'CDAB' | 'BADC' | 'DCBA';

export interface ModbusRegisterEntry {
  id: string;
  address: number; // 0-based protocol address
  table: ModbusTableType;
  count: number; // registers (for holding/input) or coils/inputs (for coil/discrete)
  format: ModbusValueFormat;
  meaning: string;
  group?: string;
  unit?: string;
  scale?: number;
  offset?: number;
  decimals?: number;
  wordOrder?: ModbusWordOrder;
  access: 'ro' | 'rw';
  slaveId?: number;
  enumMap?: Record<string, string>;
  bitLabels?: string[];
  description?: string;
}

export interface ModbusRegisterMap {
  id: string;
  name: string;
  description?: string;
  slaveId: number;
  pollIntervalMs: number;
  responseTimeoutMs: number;
  defaultWordOrder: ModbusWordOrder;
  entries: ModbusRegisterEntry[];
}

export type ModbusValueSeverity = 'normal' | 'ok' | 'warn' | 'fault';

export interface ModbusEntryLiveValue {
  entryId: string;
  updatedAt: number;
  rawWords?: number[];
  rawBools?: boolean[];
  rawHex: string;
  numericValue?: number;
  displayValue: string;
  enumLabel?: string;
  enumCode?: number;
  activeBits?: Array<{ index: number; label: string }>;
  severity: ModbusValueSeverity;
  errorText?: string;
}

export interface ModbusPollStats {
  okCount: number;
  timeoutCount: number;
  crcErrorCount: number;
  exceptionCount: number;
  lastLatencyMs: number | null;
  lastPollAt: number | null;
}

export type ModbusWireLogStatus = 'ok' | 'timeout' | 'crc_error' | 'exception' | 'tx_error';

export interface ModbusWireLogEntry {
  id: string;
  timestamp: number;
  kind: 'poll' | 'write' | 'passive';
  slaveId: number;
  fc: number;
  targetLabel: string;
  status: ModbusWireLogStatus;
  statusDetail: string;
  latencyMs: number;
  txHex: string;
  rxHex: string;
}

