import type {
  BinaryDataType,
  BinaryPlotChannel,
  DelimitedPlotChannel,
  PathPlotChannel,
  PlotChannelBase,
  PlotDecoderConfig,
  PlotFramingConfig,
  PlotProfile,
} from '../types/plotter';
import { verifyModbusCrc16 } from './serialProtocol';

export interface FramedPacket {
  bytes: number[];
  timestamp: number;
}

export const CHANNEL_PALETTE = [
  '#38bdf8', // sky
  '#34d399', // emerald
  '#fbbf24', // amber
  '#f472b6', // pink
  '#a78bfa', // violet
  '#fb7185', // rose
  '#22d3ee', // cyan
  '#a3e635', // lime
];

export function unescapeDelimiter(raw: string): number[] {
  const expanded = raw
    .replace(/\\r/g, '\r')
    .replace(/\\n/g, '\n')
    .replace(/\\t/g, '\t')
    .replace(/\\0/g, '\0');
  return Array.from(new TextEncoder().encode(expanded));
}

export function decodeCobsFrame(encoded: number[]): number[] | null {
  if (encoded.length === 0) return [];
  const out: number[] = [];
  let idx = 0;

  while (idx < encoded.length) {
    const code = encoded[idx];
    if (code === 0) return null; // Invalid COBS zero byte inside frame
    idx++;

    for (let i = 1; i < code; i++) {
      if (idx >= encoded.length) return null; // Truncated COBS frame
      out.push(encoded[idx]);
      idx++;
    }

    if (code < 0xff && idx < encoded.length) {
      out.push(0x00);
    }
  }

  return out;
}

/**
 * Stateful UART chunk -> discrete packet framer.
 */
export class StreamFramer {
  private config: PlotFramingConfig;
  private buffer: number[] = [];
  private lastByteTime = 0;
  private idleTimer: number | null = null;
  private onAsyncPacket?: (packet: FramedPacket) => void;

  constructor(config: PlotFramingConfig, onAsyncPacket?: (packet: FramedPacket) => void) {
    this.config = config;
    this.onAsyncPacket = onAsyncPacket;
  }

  public setConfig(config: PlotFramingConfig): void {
    this.config = config;
    this.reset();
  }

  public reset(): void {
    this.buffer = [];
    this.lastByteTime = 0;
    if (this.idleTimer !== null) {
      window.clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  public pushBytes(bytes: number[], timestamp: number): FramedPacket[] {
    if (bytes.length === 0) return [];
    const emitted: FramedPacket[] = [];

    if (this.config.type === 'idle_gap') {
      const gap = Math.max(2, this.config.timeoutMs || 15);
      if (this.buffer.length > 0 && this.lastByteTime > 0 && timestamp - this.lastByteTime >= gap) {
        emitted.push({ bytes: [...this.buffer], timestamp: this.lastByteTime });
        this.buffer = [];
      }
      this.buffer.push(...bytes);
      this.lastByteTime = timestamp;

      if (this.idleTimer !== null) {
        window.clearTimeout(this.idleTimer);
      }
      this.idleTimer = window.setTimeout(() => {
        if (this.buffer.length > 0) {
          const pkt: FramedPacket = { bytes: [...this.buffer], timestamp: this.lastByteTime };
          this.buffer = [];
          this.idleTimer = null;
          this.onAsyncPacket?.(pkt);
        }
      }, gap);

      return emitted;
    }

    if (this.config.type === 'cobs') {
      for (const b of bytes) {
        if (b === 0x00) {
          if (this.buffer.length > 0) {
            const decoded = decodeCobsFrame(this.buffer);
            if (decoded) {
              emitted.push({ bytes: decoded, timestamp });
            }
            this.buffer = [];
          }
        } else {
          this.buffer.push(b);
          if (this.buffer.length > 4096) this.buffer = [];
        }
      }
      return emitted;
    }

    if (this.config.type === 'fixed_size') {
      const size = Math.max(1, this.config.size || 1);
      this.buffer.push(...bytes);
      while (this.buffer.length >= size) {
        emitted.push({ bytes: this.buffer.slice(0, size), timestamp });
        this.buffer = this.buffer.slice(size);
      }
      return emitted;
    }

    // Delimiter framing
    const delim = unescapeDelimiter(this.config.delimiter || '\n');
    if (delim.length === 0) {
      emitted.push({ bytes: [...bytes], timestamp });
      return emitted;
    }

    for (const b of bytes) {
      this.buffer.push(b);
      if (this.buffer.length >= delim.length) {
        let matched = true;
        const start = this.buffer.length - delim.length;
        for (let i = 0; i < delim.length; i++) {
          if (this.buffer[start + i] !== delim[i]) {
            matched = false;
            break;
          }
        }
        if (matched) {
          const slice = this.buffer.slice(0, start);
          if (slice.length > 0) {
            emitted.push({ bytes: slice, timestamp });
          }
          this.buffer = [];
        }
      }
      if (this.buffer.length > 8192) {
        this.buffer = [];
      }
    }

    return emitted;
  }
}

function applyScaleOffset(raw: number, channel: PlotChannelBase): number {
  const scale = channel.scale ?? 1;
  const offset = channel.offset ?? 0;
  return raw * scale + offset;
}

function extractPathValue(obj: unknown, rawPath: string): number | null {
  const clean = rawPath.trim().replace(/^\$\.?/, '');
  if (!clean) {
    return typeof obj === 'number' && Number.isFinite(obj) ? obj : null;
  }

  // Split "imu.accel[0].x" into ["imu", "accel", "0", "x"]
  const tokens = clean
    .replace(/\[(\d+)\]/g, '.$1')
    .split('.')
    .filter(Boolean);

  let current: unknown = obj;
  for (const key of tokens) {
    if (current === null || typeof current !== 'object') return null;
    if (Array.isArray(current)) {
      const idx = Number(key);
      if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) return null;
      current = current[idx];
    } else {
      current = (current as Record<string, unknown>)[key];
    }
  }

  if (typeof current === 'number' && Number.isFinite(current)) return current;
  if (typeof current === 'boolean') return current ? 1 : 0;
  if (typeof current === 'string') {
    const parsed = Number(current);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function readBinaryValue(bytes: number[], offset: number, dtype: BinaryDataType): number | null {
  const sizes: Record<BinaryDataType, number> = {
    uint8: 1,
    int8: 1,
    uint16_be: 2,
    uint16_le: 2,
    int16_be: 2,
    int16_le: 2,
    uint32_be: 4,
    uint32_le: 4,
    int32_be: 4,
    int32_le: 4,
    float32_be: 4,
    float32_le: 4,
  };

  const size = sizes[dtype];
  if (offset < 0 || offset + size > bytes.length) return null;

  const view = new DataView(new Uint8Array(bytes).buffer);
  switch (dtype) {
    case 'uint8':
      return view.getUint8(offset);
    case 'int8':
      return view.getInt8(offset);
    case 'uint16_be':
      return view.getUint16(offset, false);
    case 'uint16_le':
      return view.getUint16(offset, true);
    case 'int16_be':
      return view.getInt16(offset, false);
    case 'int16_le':
      return view.getInt16(offset, true);
    case 'uint32_be':
      return view.getUint32(offset, false);
    case 'uint32_le':
      return view.getUint32(offset, true);
    case 'int32_be':
      return view.getInt32(offset, false);
    case 'int32_le':
      return view.getInt32(offset, true);
    case 'float32_be': {
      const val = view.getFloat32(offset, false);
      return Number.isFinite(val) ? val : null;
    }
    case 'float32_le': {
      const val = view.getFloat32(offset, true);
      return Number.isFinite(val) ? val : null;
    }
  }
}

export type DecoderHandler = (bytes: number[], decoder: PlotDecoderConfig) => Record<string, number> | null;

/**
 * Pluggable decoder registry keyed by decoder.type so future decoders (such as CBOR)
 * can be added cleanly without altering framing or chart rendering.
 */
const decoderRegistry: Record<string, DecoderHandler> = {
  delimited: (bytes, decoder) => {
    if (decoder.type !== 'delimited') return null;
    const text = new TextDecoder('utf-8', { fatal: false }).decode(new Uint8Array(bytes)).trim();
    if (!text) return null;

    let parts: string[];
    if (decoder.separator === 'whitespace') {
      parts = text.split(/\s+/);
    } else if (decoder.separator === 'comma') {
      parts = text.split(',').map((s) => s.trim());
    } else if (decoder.separator === 'semicolon') {
      parts = text.split(';').map((s) => s.trim());
    } else if (decoder.separator === 'tab') {
      parts = text.split('\t').map((s) => s.trim());
    } else {
      const sep = decoder.customSeparator || ',';
      parts = text.split(sep).map((s) => s.trim());
    }

    const values: Record<string, number> = {};
    let matchedCount = 0;

    for (const ch of decoder.channels) {
      if (ch.index < 0 || ch.index >= parts.length) continue;
      const num = Number(parts[ch.index]);
      if (Number.isFinite(num)) {
        values[ch.id] = applyScaleOffset(num, ch);
        matchedCount++;
      }
    }

    return matchedCount > 0 ? values : null;
  },

  json: (bytes, decoder) => {
    if (decoder.type !== 'json') return null;
    const text = new TextDecoder('utf-8', { fatal: false }).decode(new Uint8Array(bytes)).trim();
    if (!text || (!text.startsWith('{') && !text.startsWith('['))) return null;

    try {
      const parsed = JSON.parse(text) as unknown;
      const values: Record<string, number> = {};
      let matchedCount = 0;

      for (const ch of decoder.channels) {
        const val = extractPathValue(parsed, ch.path);
        if (val !== null) {
          values[ch.id] = applyScaleOffset(val, ch);
          matchedCount++;
        }
      }

      return matchedCount > 0 ? values : null;
    } catch {
      return null;
    }
  },

  binary: (bytes, decoder) => {
    if (decoder.type !== 'binary') return null;
    if (decoder.verifyModbusCrc && !verifyModbusCrc16(bytes)) {
      return null;
    }
    if (decoder.match) {
      for (const rule of decoder.match) {
        if (rule.offset < 0 || rule.offset >= bytes.length || bytes[rule.offset] !== rule.equals) {
          return null;
        }
      }
    }

    const values: Record<string, number> = {};
    let matchedCount = 0;

    for (const ch of decoder.channels) {
      const val = readBinaryValue(bytes, ch.offsetByte, ch.dtype);
      if (val !== null) {
        values[ch.id] = applyScaleOffset(val, ch);
        matchedCount++;
      }
    }

    return matchedCount > 0 ? values : null;
  },
};

export function registerPlotDecoder(type: string, handler: DecoderHandler): void {
  decoderRegistry[type] = handler;
}

export function decodeFramedPacket(bytes: number[], decoder: PlotDecoderConfig): Record<string, number> | null {
  const handler = decoderRegistry[decoder.type];
  if (!handler) return null;
  return handler(bytes, decoder);
}

/**
 * Validates and normalizes an imported JSON plot profile.
 */
export function validatePlotProfileJson(rawJson: string): { valid: boolean; profile?: PlotProfile; error?: string } {
  try {
    const obj = JSON.parse(rawJson) as Partial<PlotProfile>;
    if (!obj || typeof obj !== 'object') {
      return { valid: false, error: 'Profile root must be a JSON object.' };
    }
    if (!obj.name || typeof obj.name !== 'string') {
      return { valid: false, error: 'Missing required "name" string.' };
    }
    if (!obj.framing || typeof obj.framing !== 'object' || !('type' in obj.framing)) {
      return { valid: false, error: 'Missing valid "framing" object.' };
    }
    if (!obj.decoder || typeof obj.decoder !== 'object' || !('type' in obj.decoder)) {
      return { valid: false, error: 'Missing valid "decoder" object.' };
    }
    if (!Array.isArray(obj.decoder.channels) || obj.decoder.channels.length === 0) {
      return { valid: false, error: '"decoder.channels" must be a non-empty array.' };
    }

    const normalized: PlotProfile = {
      schemaVersion: 1,
      id: obj.id || `plot-${Date.now()}`,
      name: obj.name.trim(),
      description: obj.description,
      acquisition: obj.acquisition || { mode: 'stream' },
      framing: obj.framing,
      decoder: obj.decoder,
    };

    return { valid: true, profile: normalized };
  } catch (err) {
    return {
      valid: false,
      error: err instanceof Error ? err.message : 'Invalid JSON syntax.',
    };
  }
}

/**
 * Inspects recent incoming byte frames to automatically propose a working PlotProfile.
 */
export function autoDetectProfileFromSamples(samples: number[][]): PlotProfile | null {
  const validSamples = samples.filter((s) => s.length > 0);
  if (validSamples.length === 0) return null;

  const latest = validSamples[validSamples.length - 1];

  // 1. Check for Modbus RTU frame with valid CRC and byte-count payload (FC03/FC04)
  for (let i = validSamples.length - 1; i >= 0; i--) {
    const pkt = validSamples[i];
    if (pkt.length >= 7 && verifyModbusCrc16(pkt) && (pkt[1] === 0x03 || pkt[1] === 0x04) && pkt[2] >= 2) {
      const node = pkt[0];
      const fc = pkt[1];
      const regCount = Math.min(4, Math.floor(pkt[2] / 2));
      const channels: BinaryPlotChannel[] = Array.from({ length: regCount }, (_, idx) => ({
        id: `reg_${idx}`,
        name: `Reg ${idx}`,
        color: CHANNEL_PALETTE[idx % CHANNEL_PALETTE.length],
        offsetByte: 3 + idx * 2,
        dtype: 'uint16_be',
        scale: 1,
        offset: 0,
        visible: true,
      }));

      return {
        schemaVersion: 1,
        id: `auto-modbus-${Date.now()}`,
        name: `Auto: Modbus Node 0x${node.toString(16).toUpperCase().padStart(2, '0')}`,
        description: `Auto-detected Modbus RTU FC0${fc} response frames`,
        acquisition: { mode: 'stream' },
        framing: { type: 'idle_gap', timeoutMs: 15 },
        decoder: {
          type: 'binary',
          verifyModbusCrc: true,
          match: [
            { offset: 0, equals: node },
            { offset: 1, equals: fc },
          ],
          channels,
        },
      };
    }
  }

  // 2. Check for COBS (0x00 terminated binary)
  if (latest[latest.length - 1] === 0x00 && latest.some((b) => b < 32 && b !== 10 && b !== 13 && b !== 9)) {
    const decoded = decodeCobsFrame(latest.slice(0, -1));
    if (decoded && decoded.length >= 2) {
      const count = Math.min(4, Math.floor(decoded.length / 2));
      const channels: BinaryPlotChannel[] = Array.from({ length: count }, (_, idx) => ({
        id: `cobs_${idx}`,
        name: `Ch ${idx + 1}`,
        color: CHANNEL_PALETTE[idx % CHANNEL_PALETTE.length],
        offsetByte: idx * 2,
        dtype: 'int16_le',
        scale: 1,
        offset: 0,
        visible: true,
      }));
      return {
        schemaVersion: 1,
        id: `auto-cobs-${Date.now()}`,
        name: 'Auto: COBS Binary Stream',
        description: 'Auto-detected 0x00-delimited COBS binary frames',
        acquisition: { mode: 'stream' },
        framing: { type: 'cobs' },
        decoder: { type: 'binary', channels },
      };
    }
  }

  // 3. Try UTF-8 text inspection (JSON Lines or Delimited numbers)
  const text = new TextDecoder('utf-8', { fatal: false }).decode(new Uint8Array(latest)).trim();
  const firstLine = text.split(/\r?\n/)[0]?.trim() ?? '';

  if (firstLine.startsWith('{') || firstLine.startsWith('[')) {
    try {
      const parsed = JSON.parse(firstLine) as unknown;
      const channels: PathPlotChannel[] = [];
      if (Array.isArray(parsed)) {
        parsed.slice(0, 8).forEach((val, idx) => {
          if (typeof val === 'number') {
            channels.push({
              id: `ch_${idx}`,
              name: `Channel ${idx + 1}`,
              path: `$[${idx}]`,
              color: CHANNEL_PALETTE[idx % CHANNEL_PALETTE.length],
              scale: 1,
              offset: 0,
              visible: true,
            });
          }
        });
      } else if (parsed && typeof parsed === 'object') {
        Object.entries(parsed as Record<string, unknown>)
          .filter(([, v]) => typeof v === 'number')
          .slice(0, 8)
          .forEach(([k], idx) => {
            channels.push({
              id: k,
              name: k,
              path: `$.${k}`,
              color: CHANNEL_PALETTE[idx % CHANNEL_PALETTE.length],
              scale: 1,
              offset: 0,
              visible: true,
            });
          });
      }
      if (channels.length > 0) {
        return {
          schemaVersion: 1,
          id: `auto-json-${Date.now()}`,
          name: 'Auto: JSON Stream',
          description: 'Auto-detected JSON Lines telemetry',
          acquisition: { mode: 'stream' },
          framing: { type: 'delimiter', delimiter: '\\n' },
          decoder: { type: 'json', channels },
        };
      }
    } catch {
      // Fall through to delimited check
    }
  }

  // 4. Delimited numbers (comma, semicolon, tab, or whitespace)
  let separator: 'comma' | 'semicolon' | 'tab' | 'whitespace' = 'whitespace';
  let tokens: string[] = [];
  if (firstLine.includes(',')) {
    separator = 'comma';
    tokens = firstLine.split(',').map((s) => s.trim());
  } else if (firstLine.includes(';')) {
    separator = 'semicolon';
    tokens = firstLine.split(';').map((s) => s.trim());
  } else if (firstLine.includes('\t')) {
    separator = 'tab';
    tokens = firstLine.split('\t').map((s) => s.trim());
  } else {
    separator = 'whitespace';
    tokens = firstLine.split(/\s+/);
  }

  const channels: DelimitedPlotChannel[] = [];
  tokens.forEach((tok, idx) => {
    if (tok !== '' && Number.isFinite(Number(tok)) && channels.length < 8) {
      channels.push({
        id: `ch_${idx}`,
        name: `Ch ${idx + 1}`,
        index: idx,
        color: CHANNEL_PALETTE[channels.length % CHANNEL_PALETTE.length],
        scale: 1,
        offset: 0,
        visible: true,
      });
    }
  });

  if (channels.length > 0) {
    return {
      schemaVersion: 1,
      id: `auto-delimited-${Date.now()}`,
      name: `Auto: ${separator.charAt(0).toUpperCase() + separator.slice(1)} (${channels.length} Ch)`,
      description: `Auto-detected ${channels.length} numeric channels separated by ${separator}`,
      acquisition: { mode: 'stream' },
      framing: { type: 'delimiter', delimiter: '\\n' },
      decoder: {
        type: 'delimited',
        separator,
        channels,
      },
    };
  }

  return null;
}
