import type { LineEndingType, SavedSession, SerialFrame } from '../types/serial';

export function parseHexInput(raw: string): { valid: boolean; bytes: number[]; error?: string } {
  const cleaned = raw
    .replace(/0x/gi, '')
    .replace(/[,;:\-_]/g, ' ')
    .trim();

  if (!cleaned) {
    return { valid: true, bytes: [] };
  }

  // If user typed space-separated tokens, validate each token is 1-2 hex digits
  const tokens = cleaned.split(/\s+/);
  const bytes: number[] = [];

  for (const token of tokens) {
    if (!/^[0-9a-fA-F]+$/.test(token)) {
      return { valid: false, bytes: [], error: `Invalid hex token "${token}"` };
    }
    if (token.length <= 2) {
      bytes.push(parseInt(token, 16));
    } else if (token.length % 2 === 0) {
      for (let i = 0; i < token.length; i += 2) {
        bytes.push(parseInt(token.slice(i, i + 2), 16));
      }
    } else {
      return { valid: false, bytes: [], error: `Odd-length hex group "${token}"` };
    }
  }

  return { valid: true, bytes };
}

export function formatHexBytes(bytes: number[]): string {
  return bytes.map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' ');
}

export function formatAsciiPrintable(bytes: number[]): string {
  return bytes
    .map((b) => {
      if (b >= 32 && b <= 126) return String.fromCharCode(b);
      if (b === 10) return '↵';
      if (b === 13) return '⏎';
      if (b === 9) return '⇥';
      return '·';
    })
    .join('');
}

export function formatRawAsciiString(bytes: number[]): string {
  // Strip trailing CR/LF line terminators for clean line-by-line ASCII display
  let end = bytes.length;
  while (end > 0 && (bytes[end - 1] === 0x0a || bytes[end - 1] === 0x0d)) {
    end--;
  }

  const decoder = new TextDecoder('utf-8', { fatal: false });
  let out = '';
  let textRun: number[] = [];

  const flushRun = () => {
    if (textRun.length > 0) {
      out += decoder.decode(new Uint8Array(textRun));
      textRun = [];
    }
  };

  for (let i = 0; i < end; i++) {
    const b = bytes[i];
    if (b === 0x09 || (b >= 0x20 && b !== 0x7f)) {
      textRun.push(b);
    } else {
      flushRun();
      out += `<0x${b.toString(16).toUpperCase().padStart(2, '0')}>`;
    }
  }
  flushRun();

  return out;
}

export interface RawTerminalLine {
  id: string;
  timestamp: number;
  direction: SerialFrame['direction'];
  bytes: number[];
  sysText?: string;
  isComplete: boolean;
}

export function buildRawTerminalLines(
  frames: SerialFrame[],
  directionFilter: 'ALL' | 'RX' | 'TX' | 'BUS' = 'ALL'
): RawTerminalLine[] {
  const lines: RawTerminalLine[] = [];

  for (const frame of frames) {
    if (directionFilter !== 'ALL' && frame.direction !== directionFilter) {
      continue;
    }

    if (frame.direction === 'SYS') {
      lines.push({
        id: frame.id,
        timestamp: frame.timestamp,
        direction: 'SYS',
        bytes: [],
        sysText: frame.text,
        isComplete: true,
      });
      continue;
    }

    if (frame.bytes.length === 0) continue;

    let partIdx = 0;
    for (const b of frame.bytes) {
      const last = lines[lines.length - 1];
      if (!last || last.isComplete || last.direction !== frame.direction) {
        lines.push({
          id: `${frame.id}-${partIdx++}`,
          timestamp: frame.timestamp,
          direction: frame.direction,
          bytes: [b],
          isComplete: b === 0x0a,
        });
      } else {
        last.bytes.push(b);
        if (b === 0x0a) {
          last.isComplete = true;
        }
      }
    }
  }

  return lines;
}

export function encodeAsciiWithLineEnding(text: string, lineEnding: LineEndingType): number[] {
  const encoder = new TextEncoder();
  const base = Array.from(encoder.encode(text));
  return appendLineEnding(base, lineEnding);
}

export function appendLineEnding(bytes: number[], lineEnding: LineEndingType): number[] {
  if (lineEnding === 'cr') return [...bytes, 0x0d];
  if (lineEnding === 'lf') return [...bytes, 0x0a];
  if (lineEnding === 'crlf') return [...bytes, 0x0d, 0x0a];
  return [...bytes];
}

/**
 * Standard Modbus RTU CRC-16 (polynomial 0xA001, init 0xFFFF).
 * Returns [crcLow, crcHigh] in wire transmission order.
 */
export function computeModbusCrc16(bytes: number[]): [number, number] {
  let crc = 0xffff;
  for (const byte of bytes) {
    crc ^= byte & 0xff;
    for (let bit = 0; bit < 8; bit++) {
      if (crc & 0x0001) {
        crc = (crc >> 1) ^ 0xa001;
      } else {
        crc >>= 1;
      }
    }
  }
  return [crc & 0xff, (crc >> 8) & 0xff];
}

export function verifyModbusCrc16(bytes: number[]): boolean {
  if (bytes.length < 4) return false;
  const payload = bytes.slice(0, bytes.length - 2);
  const [lo, hi] = computeModbusCrc16(payload);
  return bytes[bytes.length - 2] === lo && bytes[bytes.length - 1] === hi;
}

const MODBUS_FC_NAMES: Record<number, string> = {
  0x01: 'Read Coils',
  0x02: 'Read Discrete Inputs',
  0x03: 'Read Holding Regs',
  0x04: 'Read Input Regs',
  0x05: 'Write Single Coil',
  0x06: 'Write Single Reg',
  0x0f: 'Write Multiple Coils',
  0x10: 'Write Multiple Regs',
};

export function decodeProtocolHint(bytes: number[]): string | undefined {
  if (bytes.length >= 4) {
    const addr = bytes[0];
    const fc = bytes[1];
    const baseFc = fc & 0x7f;
    if (addr >= 1 && addr <= 247 && MODBUS_FC_NAMES[baseFc]) {
      const crcOk = verifyModbusCrc16(bytes);
      if (crcOk) {
        if (fc & 0x80) {
          return `Modbus Node 0x${addr.toString(16).toUpperCase().padStart(2, '0')} Exception (CRC OK)`;
        }
        return `Modbus Node 0x${addr.toString(16).toUpperCase().padStart(2, '0')} · ${MODBUS_FC_NAMES[baseFc]} · CRC OK`;
      }
    }
  }

  // Check if VT100 escape sequence
  if (bytes.includes(0x1b)) {
    return 'VT100 / ANSI Escape Sequence';
  }

  return undefined;
}

export function formatTimestamp(epochMs: number): string {
  const d = new Date(epochMs);
  const hh = d.getHours().toString().padStart(2, '0');
  const mm = d.getMinutes().toString().padStart(2, '0');
  const ss = d.getSeconds().toString().padStart(2, '0');
  const ms = d.getMilliseconds().toString().padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}`;
}

export function exportSessionToJson(session: SavedSession): string {
  return JSON.stringify(
    {
      name: session.name,
      exportedAt: new Date().toISOString(),
      portConfig: session.config,
      frameCount: session.frames.length,
      frames: session.frames.map((f) => ({
        timestamp: new Date(f.timestamp).toISOString(),
        deltaMs: f.deltaMs,
        direction: f.direction,
        busNode: f.busNode ?? null,
        hex: formatHexBytes(f.bytes),
        ascii: f.text,
        decodedHint: f.decodedHint ?? null,
        byteLength: f.bytes.length,
      })),
    },
    null,
    2
  );
}

export function exportSessionToCsv(frames: SerialFrame[]): string {
  const header = 'Timestamp,Delta_ms,Direction,Bus_Node,Bytes,Hex,ASCII,Decoded_Hint';
  const escape = (val: string) => `"${val.replace(/"/g, '""')}"`;
  const rows = frames.map((f) =>
    [
      escape(formatTimestamp(f.timestamp)),
      f.deltaMs.toFixed(1),
      f.direction,
      escape(f.busNode ?? ''),
      f.bytes.length,
      escape(formatHexBytes(f.bytes)),
      escape(f.text),
      escape(f.decodedHint ?? ''),
    ].join(',')
  );
  return [header, ...rows].join('\n');
}

export function exportSessionToText(frames: SerialFrame[], includeTimestamps = true): string {
  return frames
    .map((f) => {
      const ts = includeTimestamps ? `[${formatTimestamp(f.timestamp)} +${f.deltaMs.toFixed(0)}ms] ` : '';
      const node = f.busNode ? ` (${f.busNode})` : '';
      return `${ts}${f.direction}${node}: ${f.text}`;
    })
    .join('\n');
}

export function exportSessionToHexDump(frames: SerialFrame[]): string {
  return frames
    .map((f) => {
      const ts = formatTimestamp(f.timestamp);
      const hex = formatHexBytes(f.bytes);
      const ascii = formatAsciiPrintable(f.bytes);
      return `[${ts}] ${f.direction.padEnd(3)} (${String(f.bytes.length).padStart(3)} B) | ${hex.padEnd(48)} | ${ascii}`;
    })
    .join('\n');
}

export function triggerFileDownload(filename: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}
