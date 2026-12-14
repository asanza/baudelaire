import type {
  ModbusEntryLiveValue,
  ModbusRegisterEntry,
  ModbusRegisterMap,
  ModbusTableType,
  ModbusValueFormat,
  ModbusValueSeverity,
  ModbusWordOrder,
} from '../types/modbus';
import { computeModbusCrc16, verifyModbusCrc16 } from './serialProtocol';

export const MODBUS_EXCEPTION_CODES: Record<number, string> = {
  0x01: 'Illegal Function',
  0x02: 'Illegal Data Address',
  0x03: 'Illegal Data Value',
  0x04: 'Slave Device Failure',
  0x05: 'Acknowledge',
  0x06: 'Slave Device Busy',
};

export interface ModbusPollBatch {
  id: string;
  slaveId: number;
  table: ModbusTableType;
  fc: 1 | 2 | 3 | 4;
  startAddress: number;
  quantity: number;
  entries: ModbusRegisterEntry[];
}

export function getReadFunctionCode(table: ModbusTableType): 1 | 2 | 3 | 4 {
  if (table === 'coil') return 1;
  if (table === 'discrete') return 2;
  if (table === 'holding') return 3;
  return 4;
}

export function tableFromFunctionCode(fc: number): ModbusTableType | null {
  if (fc === 1 || fc === 5 || fc === 15) return 'coil';
  if (fc === 2) return 'discrete';
  if (fc === 3 || fc === 6 || fc === 16) return 'holding';
  if (fc === 4) return 'input';
  return null;
}

export function getDefaultCountForFormat(format: ModbusValueFormat): number {
  if (format === 'uint32' || format === 'int32' || format === 'float32') return 2;
  return 1;
}

export function formatModbusAddressHex(address: number): string {
  return `0x${Math.max(0, address).toString(16).toUpperCase().padStart(4, '0')}`;
}

export function buildModbusReadRequest(
  slaveId: number,
  table: ModbusTableType,
  startAddress: number,
  quantity: number
): number[] {
  const fc = getReadFunctionCode(table);
  const pdu = [
    slaveId & 0xff,
    fc,
    (startAddress >> 8) & 0xff,
    startAddress & 0xff,
    (quantity >> 8) & 0xff,
    quantity & 0xff,
  ];
  const [lo, hi] = computeModbusCrc16(pdu);
  return [...pdu, lo, hi];
}

export function buildModbusWriteSingleCoilRequest(
  slaveId: number,
  address: number,
  on: boolean
): number[] {
  const pdu = [
    slaveId & 0xff,
    0x05,
    (address >> 8) & 0xff,
    address & 0xff,
    on ? 0xff : 0x00,
    0x00,
  ];
  const [lo, hi] = computeModbusCrc16(pdu);
  return [...pdu, lo, hi];
}

export function buildModbusWriteSingleRegisterRequest(
  slaveId: number,
  address: number,
  word: number
): number[] {
  const w = word & 0xffff;
  const pdu = [
    slaveId & 0xff,
    0x06,
    (address >> 8) & 0xff,
    address & 0xff,
    (w >> 8) & 0xff,
    w & 0xff,
  ];
  const [lo, hi] = computeModbusCrc16(pdu);
  return [...pdu, lo, hi];
}

export function buildModbusWriteMultipleRegistersRequest(
  slaveId: number,
  address: number,
  words: number[]
): number[] {
  const qty = words.length;
  const payloadBytes: number[] = [];
  for (const word of words) {
    const w = word & 0xffff;
    payloadBytes.push((w >> 8) & 0xff, w & 0xff);
  }
  const pdu = [
    slaveId & 0xff,
    0x10,
    (address >> 8) & 0xff,
    address & 0xff,
    (qty >> 8) & 0xff,
    qty & 0xff,
    payloadBytes.length & 0xff,
    ...payloadBytes,
  ];
  const [lo, hi] = computeModbusCrc16(pdu);
  return [...pdu, lo, hi];
}

/**
 * Coalesces contiguous/nearby register or coil entries of the same (slaveId, table)
 * into efficient batch Modbus read requests.
 */
export function planModbusPollBatches(map: ModbusRegisterMap): ModbusPollBatch[] {
  const groups = new Map<string, ModbusRegisterEntry[]>();

  for (const entry of map.entries) {
    const sid = entry.slaveId ?? map.slaveId;
    const key = `${sid}:${entry.table}`;
    const list = groups.get(key) ?? [];
    list.push(entry);
    groups.set(key, list);
  }

  const batches: ModbusPollBatch[] = [];

  for (const [, rawList] of groups.entries()) {
    const sorted = [...rawList].sort((a, b) => a.address - b.address);
    const first = sorted[0];
    if (!first) continue;

    const isBitTable = first.table === 'coil' || first.table === 'discrete';
    const maxGap = isBitTable ? 16 : 4;
    const maxQty = isBitTable ? 128 : 64;
    const sid = first.slaveId ?? map.slaveId;
    const fc = getReadFunctionCode(first.table);

    let batchStart = first.address;
    let batchEnd = first.address + Math.max(1, first.count);
    let batchEntries: ModbusRegisterEntry[] = [first];

    for (let i = 1; i < sorted.length; i++) {
      const entry = sorted[i];
      const entryEnd = entry.address + Math.max(1, entry.count);
      const newEnd = Math.max(batchEnd, entryEnd);
      const gap = entry.address - batchEnd;

      if (gap <= maxGap && newEnd - batchStart <= maxQty) {
        batchEnd = newEnd;
        batchEntries.push(entry);
      } else {
        batches.push({
          id: `${sid}:${first.table}:${batchStart}:${batchEnd - batchStart}`,
          slaveId: sid,
          table: first.table,
          fc,
          startAddress: batchStart,
          quantity: batchEnd - batchStart,
          entries: batchEntries,
        });
        batchStart = entry.address;
        batchEnd = entryEnd;
        batchEntries = [entry];
      }
    }

    batches.push({
      id: `${sid}:${first.table}:${batchStart}:${batchEnd - batchStart}`,
      slaveId: sid,
      table: first.table,
      fc,
      startAddress: batchStart,
      quantity: batchEnd - batchStart,
      entries: batchEntries,
    });
  }

  return batches;
}

function wordsTo4Bytes(w0: number, w1: number, order: ModbusWordOrder): Uint8Array {
  const A = (w0 >> 8) & 0xff;
  const B = w0 & 0xff;
  const C = (w1 >> 8) & 0xff;
  const D = w1 & 0xff;

  if (order === 'CDAB') return new Uint8Array([C, D, A, B]);
  if (order === 'BADC') return new Uint8Array([B, A, D, C]);
  if (order === 'DCBA') return new Uint8Array([D, C, B, A]);
  return new Uint8Array([A, B, C, D]);
}

function bytes4ToWords(bytes: Uint8Array, order: ModbusWordOrder): [number, number] {
  const A = bytes[0];
  const B = bytes[1];
  const C = bytes[2];
  const D = bytes[3];

  if (order === 'CDAB') return [(C << 8) | D, (A << 8) | B];
  if (order === 'BADC') return [(B << 8) | A, (D << 8) | C];
  if (order === 'DCBA') return [(D << 8) | C, (B << 8) | A];
  return [(A << 8) | B, (C << 8) | D];
}

export function lookupEnumLabel(
  rawValue: number,
  enumMap?: Record<string, string>
): string | undefined {
  if (!enumMap) return undefined;
  const dec = String(rawValue);
  if (dec in enumMap) return enumMap[dec];

  const hex2 = `0x${rawValue.toString(16).toUpperCase().padStart(2, '0')}`;
  if (hex2 in enumMap) return enumMap[hex2];

  const hex4 = `0x${rawValue.toString(16).toUpperCase().padStart(4, '0')}`;
  if (hex4 in enumMap) return enumMap[hex4];

  for (const [k, label] of Object.entries(enumMap)) {
    const parsed = k.trim().toLowerCase().startsWith('0x')
      ? parseInt(k.trim(), 16)
      : Number(k.trim());
    if (Number.isFinite(parsed) && parsed === rawValue) {
      return label;
    }
  }
  return undefined;
}

function inferEnumSeverity(label: string | undefined, meaning: string): ModbusValueSeverity {
  if (!label) return 'warn';
  const l = label.toLowerCase();
  if (l.includes('no error') || l.includes('healthy') || l.includes('normal') || l.includes('ok')) {
    return 'ok';
  }
  if (
    l.includes('overvoltage') ||
    l.includes('undervoltage') ||
    l.includes('overfrequency') ||
    l.includes('underfrequency') ||
    l.includes('rocof') ||
    l.includes('vector') ||
    l.includes('trip') ||
    l.includes('fault') ||
    l.includes('failure') ||
    l.includes('error') ||
    l.includes('neutral')
  ) {
    return 'fault';
  }
  if (meaning.toLowerCase().includes('device type')) {
    return 'ok';
  }
  return 'normal';
}

function formatScaledNumber(
  raw: number,
  entry: ModbusRegisterEntry
): { value: number; formatted: string } {
  const scale = entry.scale ?? 1;
  const offset = entry.offset ?? 0;
  const value = raw * scale + offset;
  const decimals =
    entry.decimals ??
    (Number.isInteger(value) && scale === 1 ? 0 : Math.abs(scale) < 0.05 ? 2 : 1);
  const numStr = value.toFixed(decimals);
  return {
    value,
    formatted: entry.unit ? `${numStr} ${entry.unit}` : numStr,
  };
}

export function decodeRegisterEntry(
  entry: ModbusRegisterEntry,
  words: number[],
  defaultWordOrder: ModbusWordOrder,
  updatedAt: number
): ModbusEntryLiveValue {
  const rawHex = words.map((w) => `0x${w.toString(16).toUpperCase().padStart(4, '0')}`).join(' ');
  const order = entry.wordOrder ?? defaultWordOrder;

  if (words.length === 0) {
    return {
      entryId: entry.id,
      updatedAt,
      rawWords: words,
      rawHex: '—',
      displayValue: 'No data',
      severity: 'warn',
    };
  }

  const w0 = words[0] & 0xffff;

  switch (entry.format) {
    case 'uint16': {
      const { value, formatted } = formatScaledNumber(w0, entry);
      return {
        entryId: entry.id,
        updatedAt,
        rawWords: words,
        rawHex,
        numericValue: value,
        displayValue: formatted,
        severity: 'normal',
      };
    }

    case 'int16': {
      const signed = w0 >= 0x8000 ? w0 - 0x10000 : w0;
      const { value, formatted } = formatScaledNumber(signed, entry);
      return {
        entryId: entry.id,
        updatedAt,
        rawWords: words,
        rawHex,
        numericValue: value,
        displayValue: formatted,
        severity: 'normal',
      };
    }

    case 'uint32': {
      const w1 = (words[1] ?? 0) & 0xffff;
      const buf = wordsTo4Bytes(w0, w1, order);
      const raw = new DataView(buf.buffer).getUint32(0, false);
      const { value, formatted } = formatScaledNumber(raw, entry);
      return {
        entryId: entry.id,
        updatedAt,
        rawWords: words,
        rawHex,
        numericValue: value,
        displayValue: formatted,
        severity: 'normal',
      };
    }

    case 'int32': {
      const w1 = (words[1] ?? 0) & 0xffff;
      const buf = wordsTo4Bytes(w0, w1, order);
      const raw = new DataView(buf.buffer).getInt32(0, false);
      const { value, formatted } = formatScaledNumber(raw, entry);
      return {
        entryId: entry.id,
        updatedAt,
        rawWords: words,
        rawHex,
        numericValue: value,
        displayValue: formatted,
        severity: 'normal',
      };
    }

    case 'float32': {
      const w1 = (words[1] ?? 0) & 0xffff;
      const buf = wordsTo4Bytes(w0, w1, order);
      const raw = new DataView(buf.buffer).getFloat32(0, false);
      if (!Number.isFinite(raw)) {
        return {
          entryId: entry.id,
          updatedAt,
          rawWords: words,
          rawHex,
          displayValue: 'NaN',
          severity: 'warn',
        };
      }
      const { value, formatted } = formatScaledNumber(raw, {
        ...entry,
        decimals: entry.decimals ?? 2,
      });
      return {
        entryId: entry.id,
        updatedAt,
        rawWords: words,
        rawHex,
        numericValue: value,
        displayValue: formatted,
        severity: 'normal',
      };
    }

    case 'enum': {
      const label = lookupEnumLabel(w0, entry.enumMap);
      const severity = inferEnumSeverity(label, entry.meaning);
      return {
        entryId: entry.id,
        updatedAt,
        rawWords: words,
        rawHex,
        numericValue: w0,
        enumCode: w0,
        enumLabel: label,
        displayValue: label ? `${label} (${w0})` : `Unknown code (${w0} / ${rawHex})`,
        severity,
      };
    }

    case 'bitfield': {
      const activeBits: Array<{ index: number; label: string }> = [];
      for (let bit = 0; bit < 16; bit++) {
        if ((w0 >> bit) & 1) {
          activeBits.push({
            index: bit,
            label: entry.bitLabels?.[bit] || `Bit ${bit}`,
          });
        }
      }
      const binStr = w0.toString(2).padStart(16, '0');
      const displayValue =
        activeBits.length > 0
          ? activeBits.map((b) => b.label).join(', ')
          : `All clear (0b${binStr})`;
      return {
        entryId: entry.id,
        updatedAt,
        rawWords: words,
        rawHex,
        numericValue: w0,
        activeBits,
        displayValue,
        severity: activeBits.length > 0 ? 'warn' : 'ok',
      };
    }

    case 'ascii': {
      const chars: number[] = [];
      for (const word of words) {
        const hi = (word >> 8) & 0xff;
        const lo = word & 0xff;
        if (hi >= 32 && hi <= 126) chars.push(hi);
        if (lo >= 32 && lo <= 126) chars.push(lo);
      }
      return {
        entryId: entry.id,
        updatedAt,
        rawWords: words,
        rawHex,
        displayValue: String.fromCharCode(...chars) || '""',
        severity: 'normal',
      };
    }

    case 'hex':
    default:
      return {
        entryId: entry.id,
        updatedAt,
        rawWords: words,
        rawHex,
        numericValue: w0,
        displayValue: rawHex,
        severity: 'normal',
      };
  }
}

export function decodeCoilEntry(
  entry: ModbusRegisterEntry,
  bools: boolean[],
  updatedAt: number
): ModbusEntryLiveValue {
  if (entry.format === 'bool' || entry.count === 1) {
    const state = Boolean(bools[0]);
    const isFaultLike =
      entry.meaning.toLowerCase().includes('error') ||
      entry.meaning.toLowerCase().includes('fault') ||
      entry.meaning.toLowerCase().includes('invalid') ||
      entry.meaning.toLowerCase().includes('trip');
    const severity: ModbusValueSeverity = state
      ? isFaultLike
        ? 'fault'
        : 'ok'
      : 'normal';
    return {
      entryId: entry.id,
      updatedAt,
      rawBools: [state],
      rawHex: state ? '1 (ON)' : '0 (OFF)',
      numericValue: state ? 1 : 0,
      displayValue: state ? 'ON' : 'OFF',
      severity,
    };
  }

  const activeBits: Array<{ index: number; label: string }> = [];
  for (let i = 0; i < bools.length; i++) {
    if (bools[i]) {
      activeBits.push({
        index: i,
        label: entry.bitLabels?.[i] || `Coil +${i}`,
      });
    }
  }
  const hexMask = bools
    .reduce((acc, val, idx) => (val ? acc | (1 << idx) : acc), 0)
    .toString(16)
    .toUpperCase()
    .padStart(4, '0');

  const isSwitchOnGroup = entry.meaning.toLowerCase().includes('switch-on');
  return {
    entryId: entry.id,
    updatedAt,
    rawBools: bools,
    rawHex: `0x${hexMask}`,
    activeBits,
    displayValue:
      activeBits.length > 0
        ? activeBits.map((b) => b.label).join(', ')
        : `0 / ${bools.length} active`,
    severity: activeBits.length > 0 ? (isSwitchOnGroup ? 'warn' : 'fault') : 'ok',
  };
}

export interface ParsedModbusReadResponse {
  kind: 'ok' | 'exception' | 'crc_error' | 'invalid';
  slaveId?: number;
  fc?: number;
  exceptionCode?: number;
  exceptionMessage?: string;
  words?: number[];
  bools?: boolean[];
}

export function parseModbusReadResponse(
  bytes: number[],
  expectedSlaveId: number,
  expectedFc: number,
  expectedQuantity: number
): ParsedModbusReadResponse {
  if (bytes.length < 5) return { kind: 'invalid' };

  const expectedByteCount =
    expectedFc === 1 || expectedFc === 2
      ? Math.ceil(expectedQuantity / 8)
      : expectedQuantity * 2;

  const decodeValidFrame = (frame: number[]): ParsedModbusReadResponse | null => {
    if (frame.length < 5 || !verifyModbusCrc16(frame)) return null;
    const slaveId = frame[0];
    const fc = frame[1];
    if (slaveId !== expectedSlaveId) return null;

    if (fc === (expectedFc | 0x80) && frame.length === 5) {
      const code = frame[2];
      return {
        kind: 'exception',
        slaveId,
        fc,
        exceptionCode: code,
        exceptionMessage:
          MODBUS_EXCEPTION_CODES[code] || `Exception 0x${code.toString(16).toUpperCase()}`,
      };
    }

    if (fc !== expectedFc) return null;
    const byteCount = frame[2];
    if (byteCount < expectedByteCount || frame.length !== 3 + byteCount + 2) {
      return null;
    }

    if (fc === 3 || fc === 4) {
      const words: number[] = [];
      for (let i = 0; i < expectedQuantity; i++) {
        const idx = 3 + i * 2;
        words.push(((frame[idx] & 0xff) << 8) | (frame[idx + 1] & 0xff));
      }
      return { kind: 'ok', slaveId, fc, words };
    }

    if (fc === 1 || fc === 2) {
      const bools: boolean[] = [];
      for (let i = 0; i < expectedQuantity; i++) {
        const byteVal = frame[3 + Math.floor(i / 8)] ?? 0;
        bools.push(Boolean((byteVal >> (i % 8)) & 1));
      }
      return { kind: 'ok', slaveId, fc, bools };
    }

    return null;
  };

  // Scan buffer for a valid CRC-verified reply (resilient to leading stray bytes or RS-485 TX echo)
  for (let offset = 0; offset <= bytes.length - 5; offset++) {
    if (bytes[offset] !== expectedSlaveId) continue;
    const fc = bytes[offset + 1];

    if (fc === (expectedFc | 0x80)) {
      const parsed = decodeValidFrame(bytes.slice(offset, offset + 5));
      if (parsed) return parsed;
    } else if (fc === expectedFc) {
      const byteCount = bytes[offset + 2];
      if (byteCount >= expectedByteCount && byteCount <= 250) {
        const frameLen = 3 + byteCount + 2;
        if (offset + frameLen <= bytes.length) {
          const parsed = decodeValidFrame(bytes.slice(offset, offset + frameLen));
          if (parsed) return parsed;
        }
      }
    }
  }

  // No valid complete frame yet; only report crc_error once a full candidate frame starting at 0 has arrived
  if (bytes[0] === expectedSlaveId) {
    const fc = bytes[1];
    if (fc === (expectedFc | 0x80)) {
      return { kind: 'crc_error' };
    }
    if (fc === expectedFc) {
      const byteCount = bytes[2];
      if (byteCount >= expectedByteCount && byteCount <= 250) {
        const expectedLen = 3 + byteCount + 2;
        if (bytes.length < expectedLen) {
          return { kind: 'invalid' };
        }
        return { kind: 'crc_error' };
      }
    }
  }

  return { kind: 'invalid' };
}

export function parseModbusWriteAck(
  bytes: number[],
  expectedSlaveId: number,
  expectedFc: number
): {
  kind: 'ok' | 'exception' | 'crc_error' | 'invalid';
  exceptionCode?: number;
  exceptionMessage?: string;
} {
  if (bytes.length < 5) return { kind: 'invalid' };

  for (let offset = 0; offset <= bytes.length - 5; offset++) {
    if (bytes[offset] !== expectedSlaveId) continue;
    const fc = bytes[offset + 1];

    if (fc === (expectedFc | 0x80)) {
      const slice = bytes.slice(offset, offset + 5);
      if (verifyModbusCrc16(slice)) {
        const code = slice[2];
        return {
          kind: 'exception',
          exceptionCode: code,
          exceptionMessage:
            MODBUS_EXCEPTION_CODES[code] || `Exception 0x${code.toString(16).toUpperCase()}`,
        };
      }
    } else if (fc === expectedFc && offset + 8 <= bytes.length) {
      const slice = bytes.slice(offset, offset + 8);
      if (verifyModbusCrc16(slice)) {
        return { kind: 'ok' };
      }
    }
  }

  if (bytes[0] === expectedSlaveId) {
    const fc = bytes[1];
    if (fc === (expectedFc | 0x80)) {
      return { kind: 'crc_error' };
    }
    if (fc === expectedFc) {
      if (bytes.length < 8) {
        return { kind: 'invalid' };
      }
      return { kind: 'crc_error' };
    }
  }

  return { kind: 'invalid' };
}

export function decodeBatchResponseValues(
  batch: ModbusPollBatch,
  parsed: ParsedModbusReadResponse,
  defaultWordOrder: ModbusWordOrder,
  updatedAt = Date.now()
): Record<string, ModbusEntryLiveValue> {
  const out: Record<string, ModbusEntryLiveValue> = {};
  if (parsed.kind !== 'ok') return out;

  for (const entry of batch.entries) {
    const offset = entry.address - batch.startAddress;
    if (offset < 0) continue;

    if ((batch.fc === 3 || batch.fc === 4) && parsed.words) {
      const slice = parsed.words.slice(offset, offset + Math.max(1, entry.count));
      out[entry.id] = decodeRegisterEntry(entry, slice, defaultWordOrder, updatedAt);
    } else if ((batch.fc === 1 || batch.fc === 2) && parsed.bools) {
      const slice = parsed.bools.slice(offset, offset + Math.max(1, entry.count));
      out[entry.id] = decodeCoilEntry(entry, slice, updatedAt);
    }
  }

  return out;
}

export function encodeModbusEntryWriteWords(
  entry: ModbusRegisterEntry,
  rawInput: string,
  defaultWordOrder: ModbusWordOrder
): { ok: true; words: number[] } | { ok: false; error: string } {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { ok: false, error: 'Enter a value to write.' };
  }

  const order = entry.wordOrder ?? defaultWordOrder;
  const scale = entry.scale ?? 1;
  const offset = entry.offset ?? 0;

  if (entry.format === 'hex' || entry.format === 'bitfield') {
    const cleaned = trimmed.replace(/^0x/i, '');
    if (!/^[0-9a-fA-F]+$/.test(cleaned)) {
      // Also accept decimal integer
      const num = Number(trimmed);
      if (!Number.isInteger(num) || num < 0 || num > 0xffff) {
        return { ok: false, error: 'Enter a hex value (e.g. 0x0001) or 0–65535.' };
      }
      return { ok: true, words: [num & 0xffff] };
    }
    const parsed = parseInt(cleaned, 16);
    return { ok: true, words: [parsed & 0xffff] };
  }

  if (entry.format === 'ascii') {
    const words: number[] = [];
    const targetRegs = Math.max(1, entry.count);
    for (let i = 0; i < targetRegs; i++) {
      const c1 = trimmed.charCodeAt(i * 2) || 0;
      const c2 = trimmed.charCodeAt(i * 2 + 1) || 0;
      words.push(((c1 & 0xff) << 8) | (c2 & 0xff));
    }
    return { ok: true, words };
  }

  const numVal = Number(trimmed);
  if (!Number.isFinite(numVal)) {
    return { ok: false, error: 'Enter a valid numeric value.' };
  }

  const rawScaled = (numVal - offset) / (scale || 1);

  if (entry.format === 'uint16' || entry.format === 'enum') {
    const rounded = Math.round(rawScaled);
    if (rounded < 0 || rounded > 65535) {
      return { ok: false, error: 'Scaled value out of uint16 range (0–65535).' };
    }
    return { ok: true, words: [rounded & 0xffff] };
  }

  if (entry.format === 'int16') {
    const rounded = Math.round(rawScaled);
    if (rounded < -32768 || rounded > 32767) {
      return { ok: false, error: 'Scaled value out of int16 range (-32768..32767).' };
    }
    return { ok: true, words: [rounded & 0xffff] };
  }

  const buf = new ArrayBuffer(4);
  const view = new DataView(buf);
  if (entry.format === 'uint32') {
    const rounded = Math.round(rawScaled);
    if (rounded < 0 || rounded > 0xffffffff) {
      return { ok: false, error: 'Scaled value out of uint32 range.' };
    }
    view.setUint32(0, rounded >>> 0, false);
    return { ok: true, words: bytes4ToWords(new Uint8Array(buf), order) };
  }

  if (entry.format === 'int32') {
    const rounded = Math.round(rawScaled);
    if (rounded < -2147483648 || rounded > 2147483647) {
      return { ok: false, error: 'Scaled value out of int32 range.' };
    }
    view.setInt32(0, rounded | 0, false);
    return { ok: true, words: bytes4ToWords(new Uint8Array(buf), order) };
  }

  if (entry.format === 'float32') {
    view.setFloat32(0, rawScaled, false);
    return { ok: true, words: bytes4ToWords(new Uint8Array(buf), order) };
  }

  return { ok: false, error: `Unsupported write format "${entry.format}".` };
}

/**
 * Passive bus helper: extracts a Master read request (FC01-FC04) so the following
 * Slave reply on an RS-485 bus can be decoded against the loaded register map.
 */
export interface PassiveModbusMasterQuery {
  slaveId: number;
  fc: 1 | 2 | 3 | 4;
  table: ModbusTableType;
  startAddress: number;
  quantity: number;
  timestamp: number;
}

export function parsePassiveMasterReadRequest(
  bytes: number[],
  timestamp = Date.now()
): PassiveModbusMasterQuery | null {
  if (bytes.length !== 8 || !verifyModbusCrc16(bytes)) return null;
  const slaveId = bytes[0];
  const fc = bytes[1];
  if (fc !== 1 && fc !== 2 && fc !== 3 && fc !== 4) return null;
  const table = tableFromFunctionCode(fc);
  if (!table) return null;
  const startAddress = ((bytes[2] & 0xff) << 8) | (bytes[3] & 0xff);
  const quantity = ((bytes[4] & 0xff) << 8) | (bytes[5] & 0xff);
  return { slaveId, fc, table, startAddress, quantity, timestamp };
}

export function decodePassiveResponseWithQuery(
  query: PassiveModbusMasterQuery,
  responseBytes: number[],
  map: ModbusRegisterMap,
  updatedAt = Date.now()
): Record<string, ModbusEntryLiveValue> | null {
  const parsed = parseModbusReadResponse(
    responseBytes,
    query.slaveId,
    query.fc,
    query.quantity
  );
  if (parsed.kind !== 'ok') return null;

  const matchingEntries = map.entries.filter((entry) => {
    const sid = entry.slaveId ?? map.slaveId;
    if (sid !== query.slaveId || entry.table !== query.table) return false;
    const end = entry.address + Math.max(1, entry.count);
    return entry.address >= query.startAddress && end <= query.startAddress + query.quantity;
  });

  if (matchingEntries.length === 0) return {};

  return decodeBatchResponseValues(
    {
      id: 'passive',
      slaveId: query.slaveId,
      table: query.table,
      fc: query.fc,
      startAddress: query.startAddress,
      quantity: query.quantity,
      entries: matchingEntries,
    },
    parsed,
    map.defaultWordOrder,
    updatedAt
  );
}

/**
 * Validates and normalizes an imported or hand-edited Modbus Register Map JSON string.
 */
export function validateModbusMapJson(raw: string): {
  valid: boolean;
  map?: ModbusRegisterMap;
  error?: string;
} {
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch (err) {
    return {
      valid: false,
      error: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { valid: false, error: 'Root JSON value must be an object.' };
  }

  const record = obj as Record<string, unknown>;
  if (typeof record.name !== 'string' || !record.name.trim()) {
    return { valid: false, error: 'Missing required string field "name".' };
  }

  const slaveId = Number(record.slaveId ?? 1);
  if (!Number.isInteger(slaveId) || slaveId < 1 || slaveId > 247) {
    return { valid: false, error: '"slaveId" must be an integer between 1 and 247.' };
  }

  const pollIntervalMs = Number(record.pollIntervalMs ?? 500);
  const responseTimeoutMs = Number(record.responseTimeoutMs ?? 350);
  const defaultWordOrder = (record.defaultWordOrder ?? 'ABCD') as ModbusWordOrder;
  if (!['ABCD', 'CDAB', 'BADC', 'DCBA'].includes(defaultWordOrder)) {
    return { valid: false, error: '"defaultWordOrder" must be ABCD, CDAB, BADC, or DCBA.' };
  }

  if (!Array.isArray(record.entries) || record.entries.length === 0) {
    return { valid: false, error: '"entries" must be a non-empty array of register/coil items.' };
  }

  const validTables: ModbusTableType[] = ['holding', 'input', 'coil', 'discrete'];
  const validFormats: ModbusValueFormat[] = [
    'uint16',
    'int16',
    'uint32',
    'int32',
    'float32',
    'enum',
    'bitfield',
    'bool',
    'bool_array',
    'hex',
    'ascii',
  ];

  const normalizedEntries: ModbusRegisterEntry[] = [];
  for (let i = 0; i < record.entries.length; i++) {
    const rawEntry = record.entries[i];
    if (!rawEntry || typeof rawEntry !== 'object') {
      return { valid: false, error: `Entry #${i + 1} must be an object.` };
    }
    const e = rawEntry as Record<string, unknown>;
    const addrRaw = e.address;
    const address =
      typeof addrRaw === 'string'
        ? addrRaw.trim().toLowerCase().startsWith('0x')
          ? parseInt(addrRaw.trim(), 16)
          : Number(addrRaw.trim())
        : Number(addrRaw);

    if (!Number.isInteger(address) || address < 0 || address > 65535) {
      return { valid: false, error: `Entry #${i + 1}: invalid "address" (expected 0..65535 or 0x0000).` };
    }

    const table = String(e.table ?? 'holding') as ModbusTableType;
    if (!validTables.includes(table)) {
      return {
        valid: false,
        error: `Entry #${i + 1}: invalid "table" "${table}" (holding, input, coil, discrete).`,
      };
    }

    const format = String(e.format ?? (table === 'coil' || table === 'discrete' ? 'bool' : 'uint16')) as ModbusValueFormat;
    if (!validFormats.includes(format)) {
      return { valid: false, error: `Entry #${i + 1}: unsupported "format" "${format}".` };
    }

    const meaning = typeof e.meaning === 'string' && e.meaning.trim() ? e.meaning.trim() : `Addr ${formatModbusAddressHex(address)}`;
    const count = Math.max(1, Number(e.count ?? getDefaultCountForFormat(format)));
    const access = e.access === 'rw' ? 'rw' : 'ro';

    let enumMap: Record<string, string> | undefined;
    if (e.enumMap && typeof e.enumMap === 'object' && !Array.isArray(e.enumMap)) {
      enumMap = {};
      for (const [k, v] of Object.entries(e.enumMap as Record<string, unknown>)) {
        enumMap[String(k)] = String(v);
      }
    }

    const bitLabels = Array.isArray(e.bitLabels)
      ? e.bitLabels.map((lbl) => String(lbl))
      : undefined;

    normalizedEntries.push({
      id: typeof e.id === 'string' && e.id.trim() ? e.id.trim() : `entry-${i}-${address}`,
      address,
      table,
      count,
      format,
      meaning,
      group: typeof e.group === 'string' ? e.group : undefined,
      unit: typeof e.unit === 'string' ? e.unit : undefined,
      scale: typeof e.scale === 'number' && Number.isFinite(e.scale) ? e.scale : undefined,
      offset: typeof e.offset === 'number' && Number.isFinite(e.offset) ? e.offset : undefined,
      decimals: typeof e.decimals === 'number' && Number.isFinite(e.decimals) ? e.decimals : undefined,
      wordOrder: e.wordOrder ? (String(e.wordOrder) as ModbusWordOrder) : undefined,
      access,
      slaveId: typeof e.slaveId === 'number' ? e.slaveId : undefined,
      enumMap,
      bitLabels,
      description: typeof e.description === 'string' ? e.description : undefined,
    });
  }

  return {
    valid: true,
    map: {
      id: typeof record.id === 'string' && record.id.trim() ? record.id.trim() : `modbus-${Date.now()}`,
      name: record.name.trim(),
      description: typeof record.description === 'string' ? record.description : undefined,
      slaveId,
      pollIntervalMs: Number.isFinite(pollIntervalMs) ? Math.max(10, pollIntervalMs) : 750,
      responseTimeoutMs: Number.isFinite(responseTimeoutMs) ? Math.max(20, responseTimeoutMs) : 350,
      defaultWordOrder,
      entries: normalizedEntries,
    },
  };
}
