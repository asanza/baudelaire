import type {
  BfiAuditIntensity,
  BfiHelloResponse,
  BfiModeId,
  BfiPinCheckResult,
  BfiProgressEvent,
  BfiRunRequest,
  BfiRunResult,
  BfiSampleEvent,
  BfiStreamEvent,
} from '../types/bfi';
import type { ParityType, StopBitsType } from '../types/serial';
import { computeModbusCrc16, formatHexBytes } from './serialProtocol';

export interface BfiWireTransport {
  sendBytes: (bytes: number[]) => Promise<void>;
  subscribeBytes: (listener: (bytes: number[]) => void) => () => void;
}

export interface BfiTimingBounds {
  charUs: number;
  t15Us: number;
  t35Us: number;
  suggestedGapsUs: number[];
}

export const BFI_MODE_LIMITS: Record<
  BfiModeId,
  { defaultCycles: number; maxCycles: number }
> = {
  timing_profile: { defaultCycles: 1000, maxCycles: 5000 },
  intra_frame_gap: { defaultCycles: 6, maxCycles: 16 },
  turnaround_collide: { defaultCycles: 200, maxCycles: 2000 },
  uart_bit_faults: { defaultCycles: 4, maxCycles: 4 },
  line_saturation: { defaultCycles: 5000, maxCycles: 100000 },
  fuzz_sweep: { defaultCycles: 2500, maxCycles: 50000 },
  bus_short: { defaultCycles: 1, maxCycles: 1 },
  batch_replay: { defaultCycles: 64, maxCycles: 64 },
};

export interface BfiAuditPresetConfig {
  id: BfiAuditIntensity;
  label: string;
  shortLabel: string;
  description: string;
  timingCycles: number;
  collideCycles: number;
  saturationCycles: number;
  fuzzCycles: number;
  grammarBatchFrames: number;
}

export const BFI_AUDIT_PRESETS: Record<BfiAuditIntensity, BfiAuditPresetConfig> = {
  quick: {
    id: 'quick',
    label: 'Quick Smoke',
    shortLabel: 'Quick (~1.3k)',
    description: 'Fast bench sanity check for iterative firmware debugging.',
    timingCycles: 150,
    collideCycles: 30,
    saturationCycles: 600,
    fuzzCycles: 400,
    grammarBatchFrames: 96,
  },
  standard: {
    id: 'standard',
    label: 'Standard Audit (Recommended)',
    shortLabel: 'Standard Audit (~9.1k)',
    description:
      'Audit-defensible IEC 62443-4-2 SL-1 baseline: 1,000-cycle p95 jitter sample, 200 collision tests, 5,000-frame zero-gap burst, 2,500-frame SRAM fuzzer, and streamed grammar verification batches.',
    timingCycles: 1000,
    collideCycles: 200,
    saturationCycles: 5000,
    fuzzCycles: 2500,
    grammarBatchFrames: 192,
  },
  deep: {
    id: 'deep',
    label: 'Deep Endurance Soak',
    shortLabel: 'Deep Soak (~35.9k)',
    description:
      'Extended pre-certification endurance soak: 2,500 timing cycles, 500 collisions, 20,000 saturation frames, 12,000 fuzzed ADUs, and expanded grammar verification batches.',
    timingCycles: 2500,
    collideCycles: 500,
    saturationCycles: 20000,
    fuzzCycles: 12000,
    grammarBatchFrames: 384,
  },
};

export function estimateBfiDurationMs(
  req: Pick<BfiRunRequest, 'mode' | 'baud' | 'parity' | 'stop_bits' | 'cycles' | 'inter_frame_us' | 'timeout_ms' | 'verify_replies'>
): number {
  const safeBaud = Math.max(300, req.baud || 115200);
  const { charUs, t35Us } = computeModbusTimingBounds(
    safeBaud,
    req.parity || 'none',
    req.stop_bits || 1
  );
  const charMs = charUs / 1000;
  const t35Ms = t35Us / 1000;
  const cycles = req.cycles || BFI_MODE_LIMITS[req.mode].defaultCycles;

  switch (req.mode) {
    case 'timing_profile':
      return Math.round(cycles * (16 * charMs + Math.max(t35Ms + 0.5, (req.inter_frame_us || 0) / 1000) + 1.2));
    case 'intra_frame_gap':
      return 1200;
    case 'uart_bit_faults':
      return 1500;
    case 'turnaround_collide':
      return Math.round(cycles * (24 * charMs + t35Ms + 5));
    case 'line_saturation':
      return Math.round(cycles * (9 * charMs + (req.inter_frame_us || 0) / 1000)) + 500;
    case 'fuzz_sweep': {
      const ckpts = cycles >= 400 ? Math.floor(cycles / 100) : Math.floor(cycles / 40);
      return Math.round(
        cycles * (132 * charMs + Math.max(t35Ms + 0.3, (req.inter_frame_us || 0) / 1000)) +
          ckpts * (16 * charMs + t35Ms + 3)
      );
    }
    case 'batch_replay': {
      const perFrameMs =
        req.verify_replies === false
          ? 16 * charMs + (req.inter_frame_us || 0) / 1000
          : 16 * charMs + Math.max(8, (req.timeout_ms || 45) * 0.45) + t35Ms + 0.5;
      return Math.round(cycles * perFrameMs + 400);
    }
    case 'bus_short':
      return 2500;
  }
}

export function estimateBfiAuditPlan(
  intensity: BfiAuditIntensity,
  baud: number,
  parity: ParityType = 'none',
  stopBits: StopBitsType = 1
): { totalFrames: number; estimatedSeconds: number } {
  const preset = BFI_AUDIT_PRESETS[intensity];
  const { suggestedGapsUs } = computeModbusTimingBounds(baud, parity, stopBits);
  const fuzzCkpts = preset.fuzzCycles >= 400 ? Math.floor(preset.fuzzCycles / 100) : Math.floor(preset.fuzzCycles / 40);
  const grammarBatches = Math.max(1, Math.ceil(preset.grammarBatchFrames / 64));
  const totalFrames =
    preset.timingCycles +
    (suggestedGapsUs.length + 1) +
    8 +
    (preset.collideCycles * 2 + 1) +
    (preset.saturationCycles + 1) +
    (preset.fuzzCycles + fuzzCkpts + 1) +
    (preset.grammarBatchFrames + grammarBatches);

  const ms =
    estimateBfiDurationMs({ mode: 'timing_profile', baud, parity, stop_bits: stopBits, cycles: preset.timingCycles }) +
    1000 +
    1200 +
    estimateBfiDurationMs({ mode: 'turnaround_collide', baud, parity, stop_bits: stopBits, cycles: preset.collideCycles }) +
    estimateBfiDurationMs({ mode: 'line_saturation', baud, parity, stop_bits: stopBits, cycles: preset.saturationCycles }) +
    estimateBfiDurationMs({ mode: 'fuzz_sweep', baud, parity, stop_bits: stopBits, cycles: preset.fuzzCycles }) +
    estimateBfiDurationMs({
      mode: 'batch_replay',
      baud,
      parity,
      stop_bits: stopBits,
      cycles: preset.grammarBatchFrames,
      verify_replies: true,
      timeout_ms: 45,
    });

  return {
    totalFrames,
    estimatedSeconds: Math.max(5, Math.round(ms / 1000)),
  };
}

export function computeModbusTimingBounds(
  baud: number,
  parity: ParityType = 'none',
  stopBits: StopBitsType = 1
): BfiTimingBounds {
  const safeBaud = Math.max(300, baud || 115200);
  const bitsPerChar = 1 + 8 + (parity !== 'none' ? 1 : 0) + stopBits;
  const charUs = Math.round((bitsPerChar * 1_000_000) / safeBaud);
  const t15Us = safeBaud > 19200 ? 750 : Math.round(1.5 * charUs);
  const t35Us = safeBaud > 19200 ? 1750 : Math.round(3.5 * charUs);

  const suggestedGapsUs = [
    Math.max(120, Math.round(t15Us * 0.6)),
    t15Us,
    Math.round((t15Us + t35Us) / 2),
    t35Us,
    Math.round(t35Us * 1.45),
    Math.round(t35Us * 2.2),
  ];

  return { charUs, t15Us, t35Us, suggestedGapsUs };
}

export function buildBfiModbusReadHex(
  slaveId: number,
  table: 'holding' | 'input' | 'coil' | 'discrete' = 'holding',
  address = 0,
  quantity = 1
): string {
  const fc = table === 'coil' ? 0x01 : table === 'discrete' ? 0x02 : table === 'input' ? 0x04 : 0x03;
  const pdu = [
    slaveId & 0xff,
    fc,
    (address >> 8) & 0xff,
    address & 0xff,
    (quantity >> 8) & 0xff,
    quantity & 0xff,
  ];
  const [lo, hi] = computeModbusCrc16(pdu);
  return formatHexBytes([...pdu, lo, hi]).replace(/\s+/g, '');
}

/**
 * Splits arbitrary byte-frame vectors into semicolon-delimited hex batches that stay
 * within the BFI-1 firmware static arena (<=64 frames, <=2200 binary bytes / ~4500 JSON chars).
 */
export function packBfiBatchHex(
  frames: number[][],
  maxFramesPerBatch = 64,
  maxBinaryBytes = 2200
): Array<{ frames: number[][]; framesHex: string }> {
  const batches: Array<{ frames: number[][]; framesHex: string }> = [];
  let current: number[][] = [];
  let currentBytes = 0;

  const flush = () => {
    if (current.length === 0) return;
    const framesHex = current
      .map((f) => f.map((b) => (b & 0xff).toString(16).padStart(2, '0').toUpperCase()).join(''))
      .join(';');
    batches.push({ frames: current, framesHex });
    current = [];
    currentBytes = 0;
  };

  for (const frame of frames) {
    if (frame.length === 0 || frame.length > 264) continue;
    if (
      current.length >= maxFramesPerBatch ||
      currentBytes + frame.length > maxBinaryBytes
    ) {
      flush();
    }
    current.push(frame);
    currentBytes += frame.length;
  }
  flush();
  return batches;
}

export function encodeNdjsonCommand(payload: Record<string, unknown>): number[] {
  const text = `${JSON.stringify(payload)}\n`;
  return Array.from(new TextEncoder().encode(text));
}

export function createBfiLineParser(onJsonLine: (evt: BfiStreamEvent, rawLine: string) => void) {
  const decoder = new TextDecoder();
  let buffer = '';

  return (chunk: number[]) => {
    buffer += decoder.decode(new Uint8Array(chunk), { stream: true });
    let nl = buffer.indexOf('\n');
    while (nl !== -1) {
      const rawLine = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (rawLine.startsWith('{') && rawLine.endsWith('}')) {
        try {
          const parsed = JSON.parse(rawLine) as BfiStreamEvent;
          onJsonLine(parsed, rawLine);
        } catch {
          // Ignore malformed JSON fragment
        }
      }
      nl = buffer.indexOf('\n');
    }
    if (buffer.length > 8192) {
      buffer = buffer.slice(-2048);
    }
  };
}

export async function bfiHandshake(
  transport: BfiWireTransport,
  timeoutMs = 1500
): Promise<BfiHelloResponse> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const unsub = transport.subscribeBytes(
      createBfiLineParser((evt) => {
        if (settled) return;
        if ('bfi' in evt && 'board' in evt) {
          settled = true;
          window.clearTimeout(timer);
          unsub();
          resolve(evt);
        } else if ('event' in evt && evt.event === 'error') {
          settled = true;
          window.clearTimeout(timer);
          unsub();
          reject(new Error(evt.message));
        }
      })
    );

    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      unsub();
      reject(new Error('No BFI/1.0 handshake response from port (verify Pico 2 W BFI-1 firmware).'));
    }, timeoutMs);

    void transport
      .sendBytes(encodeNdjsonCommand({ bfi: '1.0', cmd: 'hello' }))
      .catch((err) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        unsub();
        reject(err instanceof Error ? err : new Error(String(err)));
      });
  });
}

export async function bfiPinCheck(
  transport: BfiWireTransport,
  timeoutMs = 1500
): Promise<BfiPinCheckResult> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const unsub = transport.subscribeBytes(
      createBfiLineParser((evt) => {
        if (settled) return;
        if ('event' in evt && evt.event === 'pin_check') {
          settled = true;
          window.clearTimeout(timer);
          unsub();
          resolve(evt);
        }
      })
    );

    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      unsub();
      reject(new Error('Pin check timed out waiting for Pico 2 W BFI-1 response.'));
    }, timeoutMs);

    void transport.sendBytes(encodeNdjsonCommand({ cmd: 'pin_check' })).catch((err) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      unsub();
      reject(err instanceof Error ? err : new Error(String(err)));
    });
  });
}

export async function bfiAbort(transport: BfiWireTransport): Promise<void> {
  await transport.sendBytes(encodeNdjsonCommand({ cmd: 'abort' }));
}

export async function bfiRunStressTest(
  transport: BfiWireTransport,
  req: BfiRunRequest,
  callbacks: {
    onProgress?: (p: BfiProgressEvent) => void;
    onSample?: (s: BfiSampleEvent) => void;
    onRawLine?: (line: string) => void;
  },
  signal?: AbortSignal,
  maxInactivityMs = 45_000
): Promise<BfiRunResult> {
  const estimatedMs = estimateBfiDurationMs(req);
  const ceilingMs = Math.max(180_000, Math.round(estimatedMs * 3 + 45_000));

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Aborted before start.'));
      return;
    }

    let settled = false;
    let inactivityTimer = 0;

    const resetInactivityTimer = () => {
      window.clearTimeout(inactivityTimer);
      inactivityTimer = window.setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(
          new Error(
            `BFI-1 test "${req.mode}" stopped sending telemetry for ${Math.round(maxInactivityMs / 1000)}s.`
          )
        );
      }, maxInactivityMs);
    };

    const ceilingTimer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new Error(
          `BFI-1 test "${req.mode}" exceeded maximum run ceiling (${Math.round(ceilingMs / 1000)}s).`
        )
      );
    }, ceilingMs);

    const cleanup = () => {
      window.clearTimeout(inactivityTimer);
      window.clearTimeout(ceilingTimer);
      unsub();
      signal?.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      void bfiAbort(transport).catch(() => {});
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('Hardware stress run aborted.'));
    };

    signal?.addEventListener('abort', onAbort);
    resetInactivityTimer();

    const unsub = transport.subscribeBytes(
      createBfiLineParser((evt, rawLine) => {
        callbacks.onRawLine?.(rawLine);
        if (settled) return;
        if ('event' in evt) {
          if (evt.event === 'progress') {
            resetInactivityTimer();
            callbacks.onProgress?.(evt);
          } else if (evt.event === 'sample') {
            resetInactivityTimer();
            callbacks.onSample?.(evt);
          } else if (evt.event === 'result') {
            settled = true;
            cleanup();
            resolve(evt);
          } else if (evt.event === 'error') {
            settled = true;
            cleanup();
            reject(new Error(evt.message));
          }
        }
      })
    );

    void transport
      .sendBytes(encodeNdjsonCommand({ cmd: 'run', ...req }))
      .catch((err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      });
  });
}
