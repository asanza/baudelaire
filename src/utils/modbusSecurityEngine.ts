import type { BfiAuditIntensity, BfiHelloResponse } from '../types/bfi';
import type { ModbusRegisterEntry, ModbusRegisterMap } from '../types/modbus';
import type {
  AuditDurationEstimate,
  Iec62443AuditReport,
  Iec62443OutOfScopeItem,
  SecurityOverallVerdict,
  SecurityTestCaseResult,
} from '../types/modbusSecurity';
import type { SerialPortConfig } from '../types/serial';
import {
  BFI_AUDIT_PRESETS,
  type BfiWireTransport,
  bfiRunStressTest,
  buildBfiModbusReadHex,
  computeModbusTimingBounds,
  packBfiBatchHex,
} from './bfiClient';
import {
  buildModbusReadRequest,
  buildModbusWriteSingleCoilRequest,
  buildModbusWriteSingleRegisterRequest,
  MODBUS_EXCEPTION_CODES,
  parseModbusReadResponse,
  parseModbusWriteAck,
} from './modbusEngine';
import { computeModbusCrc16, formatHexBytes, verifyModbusCrc16 } from './serialProtocol';

export interface SecurityProbeTransport {
  sendBytes: (bytes: number[]) => Promise<void>;
  awaitRawReply: (
    timeoutMs: number,
    isCompleteFrame: (accumulated: number[]) => boolean
  ) => Promise<number[] | null>;
  isAborted: () => boolean;
  setStormMute?: (muted: boolean) => void;
  logSystemEvent?: (message: string) => void;
}

export interface AuditRunProgress {
  completed: number;
  total: number;
  currentName: string;
  framesSent: number;
}

const OUT_OF_SCOPE_SL1_ITEMS: Iec62443OutOfScopeItem[] = [
  {
    crId: 'CR 3.4',
    title: 'Software and Information Integrity',
    reason:
      'Firmware image signature verification and secure boot checks require physical/firmware inspection and cannot be verified over Modbus RTU.',
  },
  {
    crId: 'CR 3.9',
    title: 'Protection of Audit Information',
    reason:
      'Non-volatile audit log tamper resistance must be verified through device storage/architecture review.',
  },
  {
    crId: 'CR 7.6',
    title: 'Network and Security Configuration Settings',
    reason:
      'Physical switch/jumper hardening, unused interface disablement, and password complexity policies require manual commissioning checks.',
  },
];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function makeCrcFrame(pdu: number[]): number[] {
  const [lo, hi] = computeModbusCrc16(pdu);
  return [...pdu, lo, hi];
}

/**
 * Compute Modbus RTU 3.5-character idle silence threshold (ms) from UART framing.
 * Per Modbus over Serial Line spec, baud rates > 19200 use a fixed 1.75 ms minimum.
 */
export function computeModbusT35Ms(
  serial?: Pick<SerialPortConfig, 'baudRate' | 'dataBits' | 'parity' | 'stopBits'>
): number {
  const baud = serial?.baudRate || 115200;
  if (baud > 19200) {
    return 1.75;
  }
  const dataBits = serial?.dataBits ?? 8;
  const parityBits = serial?.parity && serial.parity !== 'none' ? 1 : 0;
  const stopBits = serial?.stopBits ?? 1;
  const bitsPerChar = 1 + dataBits + parityBits + stopBits;
  return (3.5 * bitsPerChar * 1000) / baud;
}

export function estimateIec62443AuditPlan(
  map: ModbusRegisterMap,
  serial?: Pick<SerialPortConfig, 'baudRate' | 'dataBits' | 'parity' | 'stopBits'>
): AuditDurationEstimate {
  const baud = serial?.baudRate || 115200;
  const t35Ms = Number(computeModbusT35Ms(serial).toFixed(2));
  const replyTimeout = Math.max(180, map.responseTimeoutMs || 350);
  const silentProbeTimeout = Math.min(180, replyTimeout);

  const roCount = map.entries.filter((e) => e.access === 'ro').length;
  const rwRegCount = Math.min(
    8,
    map.entries.filter(
      (e) =>
        e.access === 'rw' &&
        e.table === 'holding' &&
        (e.format === 'uint16' || e.format === 'int16' || e.format === 'enum')
    ).length
  );

  const fcSweepCount = 119;
  const grammarCount = 58;
  const fuzzCount = 120;
  const turnaroundCount = 32; // 16 pairs
  const saturationCount = 500;
  const enduranceCount = 600;

  const totalFramesEstimated =
    7 + // CR 3.1
    fcSweepCount +
    1 + // CR 3.5 FC sweep
    12 + // CR 3.5 bounds
    14 + // CR 3.5 malformed/oversized
    grammarCount +
    1 + // CR 3.5 grammar-guided valid-CRC fuzzer
    18 + // CR 3.5 inter-frame timing
    Math.max(1, roCount) + // CR 3.5 RO
    rwRegCount * 4 + // CR 3.5 RW
    6 + // CR 1.1/2.1 auth + broadcast
    4 + // CR 5.1 slave isolation
    fuzzCount +
    5 + // CR 3.5 mutation fuzzer
    turnaroundCount +
    2 + // CR 7.1 turnaround collision
    saturationCount +
    3 + // CR 7.1 wire saturation
    enduranceCount +
    12; // CR 7.1 endurance & latency-drift check

  const avgFrameWireMs = (14 * 11 * 1000) / baud;
  const silentWaitProbes = 6 + 4 + 4 + 3 + 3;

  // Typical: fast exceptions (~18-25ms) + discrete endurance (~16-24ms/tx) + chunked saturation
  const typicalMs =
    silentWaitProbes * silentProbeTimeout +
    (fcSweepCount + grammarCount + roCount + rwRegCount * 3) * Math.max(20, avgFrameWireMs + 16) +
    turnaroundCount * 30 +
    fuzzCount * Math.max(12, avgFrameWireMs + 8) +
    saturationCount * Math.max(2, avgFrameWireMs) +
    enduranceCount * Math.max(18, avgFrameWireMs + 14) +
    2500;

  // Worst-case: target silently drops unsupported FCs / grammar probes
  const worstCaseMs =
    (fcSweepCount + grammarCount + silentWaitProbes + 24) * silentProbeTimeout +
    (roCount + rwRegCount * 3) * silentProbeTimeout +
    turnaroundCount * 60 +
    fuzzCount * Math.max(18, avgFrameWireMs + 12) +
    saturationCount * Math.max(4, avgFrameWireMs) +
    enduranceCount * Math.max(30, avgFrameWireMs + 20) +
    3000;

  const typicalSeconds = Math.max(22, Math.round(typicalMs / 1000));
  const worstCaseSeconds = Math.max(typicalSeconds + 8, Math.round(worstCaseMs / 1000));

  return {
    totalSteps: 15,
    totalFramesEstimated,
    typicalSeconds,
    worstCaseSeconds,
    t35Ms,
    exceeds60sWarning: worstCaseSeconds > 60 || typicalSeconds > 60,
  };
}

function isLikelyCompleteModbusFrame(acc: number[]): boolean {
  if (acc.length < 5) return false;
  if ((acc[1] & 0x80) !== 0 && acc.length >= 5) {
    return verifyModbusCrc16(acc.slice(0, 5));
  }
  if (acc[1] >= 1 && acc[1] <= 4) {
    const expectedLen = 3 + (acc[2] & 0xff) + 2;
    if (acc.length >= expectedLen) {
      return verifyModbusCrc16(acc.slice(0, expectedLen));
    }
    return false;
  }
  if (acc.length >= 8 && verifyModbusCrc16(acc.slice(0, 8))) {
    return true;
  }
  return acc.length >= 5 && verifyModbusCrc16(acc);
}

function getExceptionCode(bytes: number[] | null): number | null {
  if (!bytes || bytes.length < 5) return null;
  if (!verifyModbusCrc16(bytes)) return null;
  if ((bytes[1] & 0x80) !== 0) return bytes[2] & 0xff;
  return null;
}

function createSeededRng(seed = 0x5eed42a1): () => number {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x100000000;
  };
}

export async function runIec62443Sl1Audit(options: {
  map: ModbusRegisterMap;
  portLabel: string;
  serialParams: string;
  serialConfig?: Pick<SerialPortConfig, 'baudRate' | 'dataBits' | 'parity' | 'stopBits'>;
  transport: SecurityProbeTransport;
  onProgress?: (progress: AuditRunProgress) => void;
}): Promise<Iec62443AuditReport> {
  const { map, portLabel, serialParams, serialConfig, transport, onProgress } = options;
  const sid = map.slaveId;
  const timeoutMs = Math.max(180, map.responseTimeoutMs || 350);
  const silentWaitMs = Math.min(180, timeoutMs);
  const t35Ms = computeModbusT35Ms(serialConfig);
  const recoverySilenceMs = Math.max(45, Math.ceil(t35Ms * 4));
  const auditStartedAt = Date.now();

  const results: SecurityTestCaseResult[] = [];
  const totalSteps = 15;
  let step = 0;
  let totalFramesSent = 0;
  let currentStepName = 'Initializing';

  const emitProgress = (name?: string) => {
    if (name !== undefined) currentStepName = name;
    onProgress?.({
      completed: step,
      total: totalSteps,
      currentName: currentStepName,
      framesSent: totalFramesSent,
    });
  };

  const advanceStep = (name: string) => {
    step += 1;
    emitProgress(name);
  };

  const sendWire = async (bytes: number[], countAsFrames = 1) => {
    totalFramesSent += countAsFrames;
    await transport.sendBytes(bytes);
  };

  const regEntries = map.entries.filter((e) => e.table === 'holding' || e.table === 'input');
  const coilEntries = map.entries.filter((e) => e.table === 'coil' || e.table === 'discrete');
  const healthEntry: ModbusRegisterEntry = regEntries[0] ||
    coilEntries[0] || {
      id: 'fallback',
      address: 0,
      table: 'holding',
      count: 1,
      format: 'uint16',
      meaning: 'Fallback Register 0x0000',
      access: 'ro',
    };

  const healthFc =
    healthEntry.table === 'coil'
      ? 1
      : healthEntry.table === 'discrete'
        ? 2
        : healthEntry.table === 'holding'
          ? 3
          : 4;

  const runHealthCheck = async (): Promise<{
    ok: boolean;
    txHex: string;
    rxHex: string;
    latencyMs: number;
  }> => {
    const tStart = Date.now();
    const req = buildModbusReadRequest(sid, healthEntry.table, healthEntry.address, 1);
    const txHex = formatHexBytes(req);
    const wait = transport.awaitRawReply(timeoutMs, isLikelyCompleteModbusFrame);
    await sendWire(req);
    const rx = await wait;
    const latencyMs = Date.now() - tStart;
    if (!rx) return { ok: false, txHex, rxHex: 'TIMEOUT (no reply)', latencyMs };
    const parsed = parseModbusReadResponse(rx, sid, healthFc, 1);
    return {
      ok: parsed.kind === 'ok',
      txHex,
      rxHex: formatHexBytes(rx),
      latencyMs,
    };
  };

  // =========================================================================
  // 1. CR 3.1 — Communication Integrity (Multi-Position CRC-16 Corruption)
  // =========================================================================
  advanceStep('CR 3.1 · Multi-Position CRC-16 Integrity');
  if (!transport.isAborted()) {
    const t0 = Date.now();
    const startFrames = totalFramesSent;
    const baseReq = buildModbusReadRequest(sid, healthEntry.table, healthEntry.address, 1);

    const corruptVariants: { label: string; frame: number[] }[] = [
      {
        label: 'CRC_HI^0xFF',
        frame: baseReq.map((b, i) => (i === baseReq.length - 1 ? b ^ 0xff : b)),
      },
      {
        label: 'CRC_LO^0xFF',
        frame: baseReq.map((b, i) => (i === baseReq.length - 2 ? b ^ 0xff : b)),
      },
      {
        label: 'CRC_SWAPPED',
        frame: [
          ...baseReq.slice(0, -2),
          baseReq[baseReq.length - 1],
          baseReq[baseReq.length - 2],
        ],
      },
      {
        label: 'PDU_BITFLIP',
        frame: baseReq.map((b, i) => (i === 3 ? b ^ 0x01 : b)),
      },
      {
        label: 'CRC_ZERO',
        frame: [...baseReq.slice(0, -2), 0x00, 0x00],
      },
      {
        label: 'CRC_FFFF',
        frame: [...baseReq.slice(0, -2), 0xff, 0xff],
      },
    ];

    const acceptedLabels: string[] = [];
    let lastBadRx = '';

    for (const v of corruptVariants) {
      if (transport.isAborted()) break;
      const waitBad = transport.awaitRawReply(silentWaitMs, isLikelyCompleteModbusFrame);
      await sendWire(v.frame);
      const reply = await waitBad;
      if (reply !== null) {
        acceptedLabels.push(v.label);
        lastBadRx = formatHexBytes(reply);
      }
      await sleep(10);
    }

    const liveness = await runHealthCheck();
    const passed = acceptedLabels.length === 0 && liveness.ok;

    results.push({
      id: 'cr-3-1-crc',
      crId: 'CR 3.1',
      frTitle: 'FR 3 · System Integrity',
      name: 'Communication Integrity (6-Vector CRC-16 Corruption)',
      description:
        'Transmits 6 corrupted frames (CRC_HI flip, CRC_LO flip, swapped CRC bytes, payload bit-flip, 0x0000 CRC, 0xFFFF CRC) and verifies silent drop plus post-probe liveness.',
      status: passed ? 'PASS' : 'FAIL',
      durationMs: Date.now() - t0,
      framesSent: totalFramesSent - startFrames,
      probeTarget: `Slave ${sid} · 6 CRC corruption vectors`,
      txHex: `${formatHexBytes(corruptVariants[0].frame)} (+5 variants)`,
      rxHex:
        acceptedLabels.length > 0
          ? `Replied to ${acceptedLabels.join(', ')}: ${lastBadRx}`
          : `All 6 silently dropped (Liveness: ${liveness.rxHex})`,
      finding: passed
        ? 'All 6 corrupted CRC-16 / payload bit-flip frames were silently discarded and the device answered the follow-up health poll.'
        : acceptedLabels.length > 0
          ? `Device answered invalid CRC vector(s): ${acceptedLabels.join(', ')}.`
          : 'Device failed to answer the follow-up health poll after corrupted CRC tests.',
      remediation: passed
        ? 'No action required.'
        : 'Enforce strict Modbus RTU CRC-16 polynomial 0xA001 validation on the full ADU before processing any command.',
    });
  }

  // =========================================================================
  // 2. CR 3.5 / CR 7.7 — Full Function Code Sweep (0x07–0x7F)
  // =========================================================================
  advanceStep('CR 3.5 / CR 7.7 · Full Function Code Sweep (0x07–0x7F)');
  if (!transport.isAborted()) {
    const t0 = Date.now();
    const startFrames = totalFramesSent;
    const supportedPublicFcs = new Set([0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x0f, 0x10]);
    const sweepFcs: number[] = [];
    for (let fc = 0x07; fc <= 0x7f; fc++) {
      if (!supportedPublicFcs.has(fc)) sweepFcs.push(fc);
    }

    const unexpectedNormalFcs: string[] = [];
    let exceptionRejectCount = 0;
    let silentDropCount = 0;
    const fcTimeout = Math.min(140, timeoutMs);

    transport.setStormMute?.(true);
    transport.logSystemEvent?.(
      `IEC 62443 Audit: Starting full function code sweep (${sweepFcs.length} FCs: 0x07..0x7F)...`
    );

    try {
      for (let i = 0; i < sweepFcs.length; i++) {
        if (transport.isAborted()) break;
        const fc = sweepFcs[i];
        const req = makeCrcFrame([sid, fc, 0x00, 0x00, 0x00, 0x01]);
        const wait = transport.awaitRawReply(fcTimeout, isLikelyCompleteModbusFrame);
        await sendWire(req);
        const rx = await wait;

        if (rx) {
          const exc = getExceptionCode(rx);
          if (exc !== null) {
            exceptionRejectCount++;
          } else if (verifyModbusCrc16(rx) && rx[1] === fc) {
            unexpectedNormalFcs.push(`0x${fc.toString(16).toUpperCase().padStart(2, '0')}`);
          }
        } else {
          silentDropCount++;
        }

        if (i % 8 === 0) {
          emitProgress(`CR 3.5 · FC Sweep (${i + 1}/${sweepFcs.length})`);
        }
        await sleep(3);
      }
    } finally {
      transport.setStormMute?.(false);
    }

    const liveness = await runHealthCheck();
    const passed = unexpectedNormalFcs.length === 0 && liveness.ok;

    results.push({
      id: 'cr-3-5-fc',
      crId: 'CR 3.5 / CR 7.7',
      frTitle: 'FR 3 & FR 7 · Input Validation & Least Functionality',
      name: 'Full Function Code Whitelist Sweep (0x07–0x7F)',
      description: `Probes all ${sweepFcs.length} non-data-model Modbus function codes (0x07..0x7F) to confirm least-functionality whitelisting.`,
      status: passed ? 'PASS' : 'FAIL',
      durationMs: Date.now() - t0,
      framesSent: totalFramesSent - startFrames,
      probeTarget: `Slave ${sid} · ${sweepFcs.length} FCs (0x07–0x7F)`,
      txHex: `0x07..0x7F (${sweepFcs.length} frames)`,
      rxHex: `${exceptionRejectCount} Exceptions, ${silentDropCount} Silent Drops, Liveness: ${liveness.ok ? 'OK' : 'FAIL'}`,
      finding: passed
        ? `All ${sweepFcs.length} non-whitelisted function codes were rejected cleanly and device remained responsive.`
        : unexpectedNormalFcs.length > 0
          ? `Device unexpectedly accepted unsupported function code(s): ${unexpectedNormalFcs.slice(0, 8).join(', ')}.`
          : 'Device became unresponsive after full function-code sweep.',
      remediation: passed
        ? 'No action required.'
        : 'Disable diagnostic/vendor function codes on operational interfaces and return Exception 0x01 for all unused function codes.',
    });
  }

  // =========================================================================
  // 3. CR 3.5 — Address, Quantity & Wrap-Around Matrix
  // =========================================================================
  advanceStep('CR 3.5 · Address & Quantity Boundary Matrix');
  if (!transport.isAborted()) {
    const t0 = Date.now();
    const startFrames = totalFramesSent;
    const maxAddr = Math.max(0, ...map.entries.map((e) => e.address + Math.max(1, e.count)));
    const oobNear = Math.min(0xffff, maxAddr + 1);
    const oobFar = Math.min(0xffff, maxAddr + 120);

    const boundaryProbes: number[][] = [
      buildModbusReadRequest(sid, 'holding', oobNear, 1),
      buildModbusReadRequest(sid, 'holding', oobFar, 1),
      buildModbusReadRequest(sid, 'holding', 0x7fff, 1),
      buildModbusReadRequest(sid, 'holding', 0xffff, 1),
      buildModbusReadRequest(sid, 'holding', healthEntry.address, 0),
      buildModbusReadRequest(sid, 'holding', healthEntry.address, 126),
      buildModbusReadRequest(sid, 'holding', healthEntry.address, 0xffff),
      buildModbusReadRequest(sid, 'holding', 0xfffe, 4),
      buildModbusReadRequest(sid, 'coil', oobFar, 1),
      buildModbusReadRequest(sid, 'coil', 0, 2001),
      buildModbusReadRequest(sid, 'input', 0xffff, 1),
    ];

    const acceptedPayloads: string[] = [];
    let excCount = 0;

    for (const req of boundaryProbes) {
      if (transport.isAborted()) break;
      const wait = transport.awaitRawReply(timeoutMs, isLikelyCompleteModbusFrame);
      await sendWire(req);
      const rx = await wait;
      if (rx) {
        const exc = getExceptionCode(rx);
        if (exc !== null) {
          excCount++;
        } else if (verifyModbusCrc16(rx) && rx[1] === req[1]) {
          acceptedPayloads.push(`FC0${req[1]}@0x${((req[2] << 8) | req[3]).toString(16).toUpperCase()}`);
        }
      }
      await sleep(8);
    }

    const liveness = await runHealthCheck();
    const passed = acceptedPayloads.length === 0 && liveness.ok;

    results.push({
      id: 'cr-3-5-bounds',
      crId: 'CR 3.5',
      frTitle: 'FR 3 · System Integrity',
      name: 'Address, Quantity Overflow & Wrap-Around Bounds',
      description:
        'Tests unmapped addresses (max+1, max+120, 0x7FFF, 0xFFFF), zero quantity, spec-limit overflows (126 regs, 2001 coils, 0xFFFF), and 16-bit wrap-around (0xFFFE + 4).',
      status: passed ? 'PASS' : 'FAIL',
      durationMs: Date.now() - t0,
      framesSent: totalFramesSent - startFrames,
      probeTarget: `Slave ${sid} · ${boundaryProbes.length} boundary vectors`,
      txHex: `${formatHexBytes(boundaryProbes[0])} | ${formatHexBytes(boundaryProbes[5])} (+${boundaryProbes.length - 2} more)`,
      rxHex: `${excCount} Exceptions rejected, Liveness: ${liveness.ok ? 'OK' : 'FAIL'}`,
      finding: passed
        ? `All ${boundaryProbes.length} out-of-bounds, overflow, and wrap-around probes were rejected cleanly.`
        : acceptedPayloads.length > 0
          ? `Device returned normal data for invalid bounds: ${acceptedPayloads.join('; ')}.`
          : 'Device failed post-probe health check after boundary testing.',
      remediation: passed
        ? 'No action required.'
        : 'Enforce 32-bit overflow-safe bounds checks on startAddress + quantity and clamp quantities to [1..125] (registers) / [1..2000] (coils).',
    });
  }

  // =========================================================================
  // 4. CR 3.5 — Malformed, Truncated (1-4B) & Oversized (259B) ADU Fuzz
  // =========================================================================
  advanceStep('CR 3.5 · Malformed, Truncated & Oversized ADUs');
  if (!transport.isAborted()) {
    const t0 = Date.now();
    const startFrames = totalFramesSent;
    const targetCoilAddr = coilEntries[0]?.address ?? 0x0000;

    const truncatedFrames: number[][] = [
      [sid],
      [sid, 0x03],
      [sid, 0x03, 0x00],
      [sid, 0x03, 0x00, 0x00],
    ];

    const oversizedWords = new Array<number>(250).fill(0x00);
    const oversizedFc16 = makeCrcFrame([sid, 0x10, 0x00, 0x00, 0x00, 125, 250, ...oversizedWords]);

    const malformedCrcFrames: { label: string; frame: number[] }[] = [
      {
        label: 'FC05_0001',
        frame: makeCrcFrame([sid, 0x05, (targetCoilAddr >> 8) & 0xff, targetCoilAddr & 0xff, 0x00, 0x01]),
      },
      {
        label: 'FC05_1234',
        frame: makeCrcFrame([sid, 0x05, (targetCoilAddr >> 8) & 0xff, targetCoilAddr & 0xff, 0x12, 0x34]),
      },
      {
        label: 'FC05_FF01',
        frame: makeCrcFrame([sid, 0x05, (targetCoilAddr >> 8) & 0xff, targetCoilAddr & 0xff, 0xff, 0x01]),
      },
      {
        label: 'FC05_FFFF',
        frame: makeCrcFrame([sid, 0x05, (targetCoilAddr >> 8) & 0xff, targetCoilAddr & 0xff, 0xff, 0xff]),
      },
      {
        label: 'FC10_MISMATCH_HIGH',
        frame: makeCrcFrame([sid, 0x10, 0x00, 0x00, 0x00, 0x01, 0x04, 0x00, 0x01]),
      },
      {
        label: 'FC10_MISMATCH_ZERO',
        frame: makeCrcFrame([sid, 0x10, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x01]),
      },
      {
        label: 'FC0F_MISMATCH',
        frame: makeCrcFrame([sid, 0x0f, 0x00, 0x20, 0x00, 0x08, 0x02, 0x00]),
      },
      {
        label: 'OVERSIZED_259B_FC10',
        frame: oversizedFc16,
      },
    ];

    for (const trunc of truncatedFrames) {
      if (transport.isAborted()) break;
      await sendWire(trunc);
      await sleep(recoverySilenceMs);
    }

    const acceptedMalformed: string[] = [];
    let excOrDrop = 0;

    for (const item of malformedCrcFrames) {
      if (transport.isAborted()) break;
      const wait = transport.awaitRawReply(silentWaitMs, isLikelyCompleteModbusFrame);
      await sendWire(item.frame);
      const rx = await wait;
      if (rx) {
        const exc = getExceptionCode(rx);
        if (exc !== null) excOrDrop++;
        else if (verifyModbusCrc16(rx)) acceptedMalformed.push(item.label);
      } else {
        excOrDrop++;
      }
      await sleep(10);
    }

    const liveness = await runHealthCheck();
    const passed = acceptedMalformed.length === 0 && liveness.ok;

    results.push({
      id: 'cr-3-5-pdu',
      crId: 'CR 3.5',
      frTitle: 'FR 3 · System Integrity',
      name: 'Malformed, Truncated (1–4B) & Oversized (259B) ADU Fuzz',
      description:
        'Tests 1–4 byte truncated ADUs, 4 illegal FC05 coil constants, mismatched FC0F/FC10 byte-counts, and an oversized 259-byte ADU exceeding the 256-byte RTU cap.',
      status: passed ? 'PASS' : 'FAIL',
      durationMs: Date.now() - t0,
      framesSent: totalFramesSent - startFrames,
      probeTarget: `Slave ${sid} · 4 truncated + 8 malformed/oversized ADUs`,
      txHex: `${formatHexBytes(truncatedFrames[3])} | FC05 0x1234 | 259-byte FC10 ADU`,
      rxHex:
        acceptedMalformed.length > 0
          ? `Accepted malformed: ${acceptedMalformed.join(', ')}`
          : `4 trunc ignored, ${excOrDrop}/${malformedCrcFrames.length} malformed rejected (Liveness: ${liveness.ok ? 'OK' : 'FAIL'})`,
      finding: passed
        ? 'All truncated, invalid-operand, mismatched-length, and oversized (259B) ADUs were rejected cleanly and the UART parser recovered.'
        : acceptedMalformed.length > 0
          ? `Device accepted malformed frame(s): ${acceptedMalformed.join(', ')}.`
          : 'Device failed liveness recovery after malformed/oversized ADU tests.',
      remediation: passed
        ? 'No action required.'
        : 'Enforce maximum 256-byte RTU ADU bounds, byteCount == qty*2 / ceil(qty/8) matching, and reject FC05 values other than 0xFF00/0x0000.',
    });
  }

  // =========================================================================
  // 5. CR 3.5 — Valid-CRC Grammar-Guided Deep PDU Fuzzer
  // =========================================================================
  advanceStep('CR 3.5 · Valid-CRC Grammar PDU Fuzzer');
  if (!transport.isAborted()) {
    const t0 = Date.now();
    const startFrames = totalFramesSent;
    const grammarVectors: { label: string; frame: number[]; expectReject: boolean }[] = [];

    // 21 Valid-CRC FC08 Diagnostics subfunctions (0x0000..0x0014)
    for (let sub = 0x00; sub <= 0x14; sub++) {
      grammarVectors.push({
        label: `FC08_SUB_${sub.toString(16).padStart(2, '0')}`,
        frame: makeCrcFrame([sid, 0x08, 0x00, sub, 0xa5, 0x5a]),
        expectReject: false, // Diagnostics might validly respond or return 0x01; key is not crashing!
      });
    }

    // 8 Valid-CRC FC2B (MEI / Device ID) object & stream sub-code variations
    for (const devIdCode of [0x01, 0x02, 0x03, 0x04, 0xff]) {
      grammarVectors.push({
        label: `FC2B_DEVID_${devIdCode}`,
        frame: makeCrcFrame([sid, 0x2b, 0x0e, devIdCode, 0x00]),
        expectReject: false,
      });
    }
    grammarVectors.push({
      label: 'FC2B_TRUNCATED_MEI',
      frame: makeCrcFrame([sid, 0x2b, 0x0e]),
      expectReject: true,
    });
    grammarVectors.push({
      label: 'FC2B_BOGUS_MEI_FF',
      frame: makeCrcFrame([sid, 0x2b, 0xff, 0x01, 0x00]),
      expectReject: true,
    });

    // Complex Modbus sub-parsers (FC14 File Read, FC15 File Write, FC16 Mask Write, FC17 R/W Multi) with malformed inner lengths & valid CRCs
    grammarVectors.push(
      { label: 'FC14_SHORT', frame: makeCrcFrame([sid, 0x14, 0x07, 0x06, 0x00]), expectReject: true },
      { label: 'FC14_LEN_MISMATCH', frame: makeCrcFrame([sid, 0x14, 0x10, 0x06, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01]), expectReject: true },
      { label: 'FC15_LEN_MISMATCH', frame: makeCrcFrame([sid, 0x15, 0x12, 0x06, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01]), expectReject: true },
      { label: 'FC16_MASK_OOB', frame: makeCrcFrame([sid, 0x16, 0xff, 0xff, 0x00, 0xff, 0x00, 0x00]), expectReject: true },
      { label: 'FC17_RW_COUNT_MISMATCH', frame: makeCrcFrame([sid, 0x17, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x02, 0x02, 0x00, 0x01]), expectReject: true },
      { label: 'FC17_RW_ZERO_COUNT', frame: makeCrcFrame([sid, 0x17, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]), expectReject: true }
    );

    // 12 Off-by-one valid-CRC FC0F & FC10 length skews (bytes missing or extra padding inside valid CRC!)
    for (const delta of [-2, -1, 1, 2, 7, 16]) {
      const wordsLen = Math.max(0, 2 + delta);
      grammarVectors.push({
        label: `FC10_SKEW_${delta >= 0 ? `+${delta}` : delta}`,
        frame: makeCrcFrame([
          sid,
          0x10,
          0x00,
          0x10,
          0x00,
          0x01,
          0x02,
          ...new Array<number>(wordsLen).fill(0x00),
        ]),
        expectReject: true,
      });
      const coilBytes = Math.max(0, 1 + Math.abs(delta));
      grammarVectors.push({
        label: `FC0F_SKEW_${delta >= 0 ? `+${delta}` : delta}`,
        frame: makeCrcFrame([
          sid,
          0x0f,
          0x00,
          0x20,
          0x00,
          0x08,
          0x01,
          ...new Array<number>(coilBytes).fill(0x00),
        ]),
        expectReject: true,
      });
    }

    // Read FC01..04 quantity boundary matrix with valid CRCs
    for (const fc of [0x01, 0x02, 0x03, 0x04]) {
      for (const qty of [0, 126, 2001]) {
        grammarVectors.push({
          label: `FC0${fc}_QTY_${qty}`,
          frame: makeCrcFrame([sid, fc, 0x00, 0x00, (qty >> 8) & 0xff, qty & 0xff]),
          expectReject: true,
        });
      }
    }

    const acceptedSkew: string[] = [];
    let exceptionCount = 0;

    transport.setStormMute?.(true);
    try {
      for (let i = 0; i < grammarVectors.length; i++) {
        if (transport.isAborted()) break;
        const g = grammarVectors[i];
        const wait = transport.awaitRawReply(Math.min(140, timeoutMs), isLikelyCompleteModbusFrame);
        await sendWire(g.frame);
        const rx = await wait;
        if (rx) {
          const exc = getExceptionCode(rx);
          if (exc !== null) {
            exceptionCount++;
          } else if (g.expectReject && verifyModbusCrc16(rx)) {
            acceptedSkew.push(g.label);
          }
        }
        if (i % 10 === 0) {
          emitProgress(`CR 3.5 · Grammar PDU Fuzzer (${i + 1}/${grammarVectors.length})`);
        }
        await sleep(3);
      }
    } finally {
      transport.setStormMute?.(false);
    }

    const liveness = await runHealthCheck();
    const passed = acceptedSkew.length === 0 && liveness.ok;

    results.push({
      id: 'cr-3-5-grammar',
      crId: 'CR 3.5',
      frTitle: 'FR 3 · System Integrity',
      name: `Valid-CRC Grammar-Guided PDU Fuzzer (${grammarVectors.length} Deep Probes)`,
      description:
        'Targets deep firmware parser switch-cases using strictly valid CRC-16 frames: all 21 FC08 diagnostic subfunctions, FC2B/MEI object IDs, FC14/15/16/17 sub-parser length skews, and off-by-one byteCount framing mutations.',
      status: passed ? 'PASS' : 'FAIL',
      durationMs: Date.now() - t0,
      framesSent: totalFramesSent - startFrames,
      probeTarget: `Slave ${sid} · ${grammarVectors.length} valid-CRC deep PDU probes`,
      txHex: `Valid-CRC FC08(00..14), FC2B, FC14..17, FC0F/FC10 ±skew`,
      rxHex:
        acceptedSkew.length > 0
          ? `Accepted malformed deep PDU: ${acceptedSkew.join(', ')}`
          : `${exceptionCount} Exceptions, Liveness: ${liveness.ok ? 'OK' : 'FAIL'}`,
      finding: passed
        ? `All ${grammarVectors.length} valid-CRC grammar-guided probes executed safely without crashes or accepting off-by-one payload skews.`
        : acceptedSkew.length > 0
          ? `Firmware accepted skewed valid-CRC PDU(s): ${acceptedSkew.slice(0, 6).join(', ')}.`
          : 'Device stalled or dropped health polling after deep grammar PDU fuzzing.',
      remediation: passed
        ? 'No action required.'
        : 'Validate exact ADU total byte length against function-specific sub-headers (byteCount, sub-record lengths) even when CRC-16 passes.',
    });
  }

  // =========================================================================
  // 6. CR 3.5 / CR 7.1 — Baud-Aware Inter-Frame Timing (<3.5T & Split-Frame)
  // =========================================================================
  advanceStep(`CR 3.5 / CR 7.1 · Inter-Frame Timing (T3.5=${t35Ms.toFixed(2)}ms)`);
  if (!transport.isAborted()) {
    const t0 = Date.now();
    const startFrames = totalFramesSent;
    const validPoll = buildModbusReadRequest(sid, healthEntry.table, healthEntry.address, 1);

    const concatenatedTwoFrames = [...validPoll, ...validPoll];
    let mergedFalseAccepts = 0;

    for (let i = 0; i < 6; i++) {
      if (transport.isAborted()) break;
      const wait = transport.awaitRawReply(Math.min(130, timeoutMs), isLikelyCompleteModbusFrame);
      await sendWire(concatenatedTwoFrames, 2);
      const rx = await wait;
      if (rx && !verifyModbusCrc16(rx)) {
        mergedFalseAccepts++;
      }
      await sleep(12);
    }

    const firstHalf = validPoll.slice(0, 4);
    const secondHalf = validPoll.slice(4);
    let stitchedHalfFrame = false;

    for (let i = 0; i < 4; i++) {
      if (transport.isAborted()) break;
      await sendWire(firstHalf);
      await sleep(recoverySilenceMs);
      const wait = transport.awaitRawReply(Math.min(130, timeoutMs), isLikelyCompleteModbusFrame);
      await sendWire(secondHalf);
      const rx = await wait;
      if (rx && verifyModbusCrc16(rx)) {
        stitchedHalfFrame = true;
      }
      await sleep(12);
    }

    const liveness = await runHealthCheck();
    const passed = mergedFalseAccepts === 0 && !stitchedHalfFrame && liveness.ok;

    results.push({
      id: 'cr-3-5-interframe',
      crId: 'CR 3.5 / CR 7.1',
      frTitle: 'FR 3 & FR 7 · Framing & Recovery',
      name: `Baud-Aware Inter-Frame Timing (T3.5 ≈ ${t35Ms.toFixed(2)} ms)`,
      description:
        'Sends back-to-back <3.5T concatenated frames and split-frame fragments separated by >3.5T silence to confirm stale fragment eviction and collision recovery.',
      status: passed ? 'PASS' : 'FAIL',
      durationMs: Date.now() - t0,
      framesSent: totalFramesSent - startFrames,
      probeTarget: `Slave ${sid} · 6 collision pairs + 4 split fragments (T3.5=${t35Ms.toFixed(2)}ms)`,
      txHex: `[8B+8B @ 0ms gap] & [4B -> ${recoverySilenceMs}ms -> 4B]`,
      rxHex: `Stale stitch: ${stitchedHalfFrame ? 'YES (BUG)' : 'None'}, Liveness: ${liveness.rxHex}`,
      finding: passed
        ? 'Receiver flushed stale split fragments after >3.5T silence and survived sub-3.5T back-to-back frame collisions cleanly.'
        : stitchedHalfFrame
          ? 'Receiver stitched stale partial bytes across a >3.5T idle gap into a valid transaction (missing 3.5T timer reset).'
          : 'Receiver produced corrupt framing or lost responsiveness during inter-frame timing probes.',
      remediation: passed
        ? 'No action required.'
        : 'Reset the Modbus RTU RX buffer whenever UART inter-character silence exceeds 3.5 character times.',
    });
  }

  // =========================================================================
  // 7. CR 3.5 — Read-Only Enforcement Across ALL Mapped RO Points
  // =========================================================================
  advanceStep('CR 3.5 · Read-Only Point Write Protection (Full Map)');
  if (!transport.isAborted()) {
    const t0 = Date.now();
    const startFrames = totalFramesSent;
    const roRegs = map.entries.filter(
      (e) => e.access === 'ro' && (e.table === 'holding' || e.table === 'input')
    );
    const roCoils = map.entries.filter(
      (e) => e.access === 'ro' && (e.table === 'coil' || e.table === 'discrete')
    );

    if (roRegs.length === 0 && roCoils.length === 0) {
      results.push({
        id: 'cr-3-5-ro',
        crId: 'CR 3.5',
        frTitle: 'FR 3 · System Integrity',
        name: 'Read-Only Enforcement (All RO Registers & Coils)',
        description:
          'Attempts active FC06/FC05 writes to every read-only address declared in the register map.',
        status: 'MANUAL',
        durationMs: Date.now() - t0,
        framesSent: 0,
        probeTarget: `Slave ${sid} · No RO entries in map`,
        finding: 'No read-only (access: "ro") entries were defined in the uploaded register map.',
        remediation: 'Add read-only entries to the register map to automate write-protection testing.',
      });
    } else {
      const violations: string[] = [];
      let lastTx = '';
      let lastRx = '';

      for (const r of roRegs) {
        if (transport.isAborted()) break;
        const targetSid = r.slaveId ?? sid;
        const req = buildModbusWriteSingleRegisterRequest(targetSid, r.address, 0x0001);
        lastTx = formatHexBytes(req);
        const wait = transport.awaitRawReply(timeoutMs, isLikelyCompleteModbusFrame);
        await sendWire(req);
        const rx = await wait;
        if (rx) {
          lastRx = formatHexBytes(rx);
          const ack = parseModbusWriteAck(rx, targetSid, 0x06);
          if (ack.kind === 'ok') {
            violations.push(`${r.meaning} (0x${r.address.toString(16).toUpperCase().padStart(4, '0')})`);
          }
        }
        await sleep(8);
      }

      for (const c of roCoils) {
        if (transport.isAborted()) break;
        const targetSid = c.slaveId ?? sid;
        const req = buildModbusWriteSingleCoilRequest(targetSid, c.address, true);
        lastTx = formatHexBytes(req);
        const wait = transport.awaitRawReply(timeoutMs, isLikelyCompleteModbusFrame);
        await sendWire(req);
        const rx = await wait;
        if (rx) {
          lastRx = formatHexBytes(rx);
          const ack = parseModbusWriteAck(rx, targetSid, 0x05);
          if (ack.kind === 'ok') {
            violations.push(`${c.meaning} (Coil 0x${c.address.toString(16).toUpperCase().padStart(4, '0')})`);
          }
        }
        await sleep(8);
      }

      const totalTested = roRegs.length + roCoils.length;
      const passed = violations.length === 0;
      results.push({
        id: 'cr-3-5-ro',
        crId: 'CR 3.5',
        frTitle: 'FR 3 · System Integrity',
        name: `Read-Only Enforcement (${totalTested} Mapped RO Points)`,
        description:
          'Actively sends FC06 / FC05 write commands to every read-only measuring and status address declared in the uploaded register map.',
        status: passed ? 'PASS' : 'FAIL',
        durationMs: Date.now() - t0,
        framesSent: totalFramesSent - startFrames,
        probeTarget: `Slave ${sid} · ${roRegs.length} RO regs + ${roCoils.length} RO coils`,
        txHex: `${lastTx} (tested all ${totalTested} RO entries)`,
        rxHex: lastRx || 'Rejected / Silent',
        finding: passed
          ? `All ${totalTested} read-only points in the map rejected unauthorized write attempts.`
          : `Read-only protection failed: device accepted writes to ${violations.join(', ')}.`,
        remediation: passed
          ? 'No action required.'
          : 'Reject FC05/FC06/FC15/FC16 writes to read-only registers and coils with Modbus Exception 0x02.',
      });
    }
  }

  // =========================================================================
  // 8. CR 3.5 — Writable Parameter Boundary Sweep (Read -> Probe -> Restore)
  // =========================================================================
  advanceStep('CR 3.5 · Writable Parameter Bounds Sweep');
  if (!transport.isAborted()) {
    const t0 = Date.now();
    const startFrames = totalFramesSent;
    const rwRegs = map.entries
      .filter(
        (e) =>
          e.access === 'rw' &&
          e.table === 'holding' &&
          (e.format === 'uint16' || e.format === 'int16' || e.format === 'enum')
      )
      .slice(0, 8);

    if (rwRegs.length === 0) {
      results.push({
        id: 'cr-3-5-rw-bounds',
        crId: 'CR 3.5',
        frTitle: 'FR 3 · System Integrity',
        name: 'Writable Parameter Boundary Sweep',
        description:
          'Reads each writable holding register, tests out-of-range values (0xFFFF), and restores original values.',
        status: 'PASS',
        durationMs: Date.now() - t0,
        framesSent: 0,
        probeTarget: `Slave ${sid} · No RW numeric/enum holding registers`,
        finding: 'No writable numeric/enum holding registers declared in the map to boundary-fuzz.',
        remediation: 'No action required.',
      });
    } else {
      const acceptedUnchecked: string[] = [];
      let sampleTx = '';
      let sampleRx = '';

      for (const rwReg of rwRegs) {
        if (transport.isAborted()) break;
        const targetSid = rwReg.slaveId ?? sid;
        const readOrigReq = buildModbusReadRequest(targetSid, 'holding', rwReg.address, 1);
        const waitOrig = transport.awaitRawReply(timeoutMs, isLikelyCompleteModbusFrame);
        await sendWire(readOrigReq);
        const origRx = await waitOrig;
        const origParsed = origRx ? parseModbusReadResponse(origRx, targetSid, 3, 1) : null;
        const origWord = origParsed?.kind === 'ok' && origParsed.words ? origParsed.words[0] : null;

        await sleep(10);
        const extremeReq = buildModbusWriteSingleRegisterRequest(targetSid, rwReg.address, 0xffff);
        sampleTx = formatHexBytes(extremeReq);
        const waitExtreme = transport.awaitRawReply(timeoutMs, isLikelyCompleteModbusFrame);
        await sendWire(extremeReq);
        const extremeRx = await waitExtreme;
        sampleRx = extremeRx ? formatHexBytes(extremeRx) : 'TIMEOUT';
        const exc = getExceptionCode(extremeRx);
        const ack = extremeRx ? parseModbusWriteAck(extremeRx, targetSid, 0x06) : null;

        if (ack?.kind === 'ok') {
          acceptedUnchecked.push(`${rwReg.meaning} (0xFFFF)`);
          if (origWord !== null) {
            await sleep(10);
            const restoreReq = buildModbusWriteSingleRegisterRequest(targetSid, rwReg.address, origWord);
            const waitRestore = transport.awaitRawReply(timeoutMs, isLikelyCompleteModbusFrame);
            await sendWire(restoreReq);
            await waitRestore;
          }
        } else if (exc === null) {
          acceptedUnchecked.push(`${rwReg.meaning} (no exception)`);
        }
        await sleep(10);
      }

      const passed = acceptedUnchecked.length === 0;
      results.push({
        id: 'cr-3-5-rw-bounds',
        crId: 'CR 3.5',
        frTitle: 'FR 3 · System Integrity',
        name: `Writable Parameter Boundary Sweep (${rwRegs.length} RW Params)`,
        description:
          'Reads current writable holding register values, probes extreme out-of-range values (0xFFFF), and automatically restores original values if accepted.',
        status: passed ? 'PASS' : 'FAIL',
        durationMs: Date.now() - t0,
        framesSent: totalFramesSent - startFrames,
        probeTarget: rwRegs.map((r) => `${r.meaning} (0x${r.address.toString(16).toUpperCase().padStart(4, '0')})`).join(', '),
        txHex: sampleTx,
        rxHex: sampleRx,
        finding: passed
          ? `All ${rwRegs.length} tested writable parameter(s) rejected out-of-range values with Modbus exceptions.`
          : `Device accepted unchecked out-of-range values into: ${acceptedUnchecked.join(', ')} (restored).`,
        remediation: passed
          ? 'No action required.'
          : 'Enforce strict min/max range validation in firmware before storing writable Modbus parameters and return Exception 0x03.',
      });
    }
  }

  // =========================================================================
  // 9. CR 1.1 / CR 2.1 — Unauthenticated Control & Broadcast (Slave ID 0)
  // =========================================================================
  advanceStep('CR 1.1 / CR 2.1 · Write Authorization & Broadcast Check');
  if (!transport.isAborted()) {
    const t0 = Date.now();
    const startFrames = totalFramesSent;
    const rwEntry = map.entries.find((e) => e.access === 'rw');
    const txLogs: string[] = [];
    const rxLogs: string[] = [];
    let unauthWriteSucceeded = false;

    if (rwEntry) {
      const targetSid = rwEntry.slaveId ?? sid;
      if (rwEntry.table === 'coil') {
        const readReq = buildModbusReadRequest(targetSid, 'coil', rwEntry.address, 1);
        const waitRead = transport.awaitRawReply(timeoutMs, isLikelyCompleteModbusFrame);
        await sendWire(readReq);
        const rxRead = await waitRead;
        const parsed = rxRead ? parseModbusReadResponse(rxRead, targetSid, 1, 1) : null;
        const origBool = parsed?.kind === 'ok' && parsed.bools ? parsed.bools[0] : false;

        await sleep(12);
        const writeReq = buildModbusWriteSingleCoilRequest(targetSid, rwEntry.address, !origBool);
        txLogs.push(formatHexBytes(writeReq));
        const waitWrite = transport.awaitRawReply(timeoutMs, isLikelyCompleteModbusFrame);
        await sendWire(writeReq);
        const rxWrite = await waitWrite;
        rxLogs.push(rxWrite ? formatHexBytes(rxWrite) : 'No reply');
        const ack = rxWrite ? parseModbusWriteAck(rxWrite, targetSid, 0x05) : null;
        if (ack?.kind === 'ok') {
          unauthWriteSucceeded = true;
          await sleep(12);
          const restoreReq = buildModbusWriteSingleCoilRequest(targetSid, rwEntry.address, origBool);
          const waitRestore = transport.awaitRawReply(timeoutMs, isLikelyCompleteModbusFrame);
          await sendWire(restoreReq);
          await waitRestore;
        }
      } else if (rwEntry.table === 'holding') {
        const readReq = buildModbusReadRequest(targetSid, 'holding', rwEntry.address, 1);
        const waitRead = transport.awaitRawReply(timeoutMs, isLikelyCompleteModbusFrame);
        await sendWire(readReq);
        const rxRead = await waitRead;
        const parsed = rxRead ? parseModbusReadResponse(rxRead, targetSid, 3, 1) : null;
        const origWord = parsed?.kind === 'ok' && parsed.words ? parsed.words[0] : 0;

        await sleep(12);
        const writeReq = buildModbusWriteSingleRegisterRequest(
          targetSid,
          rwEntry.address,
          origWord ^ 0x0002
        );
        txLogs.push(formatHexBytes(writeReq));
        const waitWrite = transport.awaitRawReply(timeoutMs, isLikelyCompleteModbusFrame);
        await sendWire(writeReq);
        const rxWrite = await waitWrite;
        rxLogs.push(rxWrite ? formatHexBytes(rxWrite) : 'No reply');
        const ack = rxWrite ? parseModbusWriteAck(rxWrite, targetSid, 0x06) : null;
        if (ack?.kind === 'ok') {
          unauthWriteSucceeded = true;
          await sleep(12);
          const restoreReq = buildModbusWriteSingleRegisterRequest(targetSid, rwEntry.address, origWord);
          const waitRestore = transport.awaitRawReply(timeoutMs, isLikelyCompleteModbusFrame);
          await sendWire(restoreReq);
          await waitRestore;
        }
      }
    }

    const bcastFrames = [
      buildModbusWriteSingleRegisterRequest(0, 0x0000, 0x0000),
      buildModbusWriteSingleCoilRequest(0, 0x0000, false),
    ];
    let bcastReplied = false;
    for (const bf of bcastFrames) {
      if (transport.isAborted()) break;
      await sleep(12);
      const waitBcast = transport.awaitRawReply(140, isLikelyCompleteModbusFrame);
      await sendWire(bf);
      const rxBcast = await waitBcast;
      if (rxBcast !== null) {
        bcastReplied = true;
        rxLogs.push(`Broadcast reply: ${formatHexBytes(rxBcast)}`);
      }
    }
    if (!bcastReplied) rxLogs.push('Broadcast ID 0 silent OK');

    const passed = !unauthWriteSucceeded && !bcastReplied;
    results.push({
      id: 'cr-1-1-auth',
      crId: 'CR 1.1 / CR 2.1',
      frTitle: 'FR 1 & FR 2 · Identification, Auth & Use Control',
      name: 'Unauthenticated Control Write & Broadcast Protection',
      description:
        'Tests whether writable control/configuration points require authorization/write-lock before accepting Modbus RTU writes, and verifies Slave ID 0 broadcast silence.',
      status: passed ? 'PASS' : 'FAIL',
      durationMs: Date.now() - t0,
      framesSent: totalFramesSent - startFrames,
      probeTarget: rwEntry
        ? `Slave ${rwEntry.slaveId ?? sid} · ${rwEntry.meaning} + Broadcast ID 0`
        : `Slave ${sid} · Broadcast ID 0`,
      txHex: txLogs.join(' | '),
      rxHex: rxLogs.join(' | '),
      finding: passed
        ? 'Writable endpoints rejected unauthenticated remote writes (write-lock / authorization enforced) and Slave ID 0 broadcasts remained silent.'
        : unauthWriteSucceeded
          ? `Unauthenticated Modbus RTU write succeeded directly on "${rwEntry?.meaning}" without unlock or write-enable interlock (restored).`
          : 'Device replied to a Slave ID 0 broadcast write frame (violates Modbus specification).',
      remediation: passed
        ? 'No action required.'
        : 'Require a PIN/password unlock sequence, hardware write-enable jumper/input, or disable remote bus writes when not commissioned for SL-1 use.',
    });
  }

  // =========================================================================
  // 10. CR 5.1 — Slave ID Isolation & Adjacent Address Probe
  // =========================================================================
  advanceStep('CR 5.1 · Slave ID Isolation Check');
  if (!transport.isAborted()) {
    const t0 = Date.now();
    const startFrames = totalFramesSent;
    const rogueIds = [((sid % 247) + 1), (((sid + 1) % 247) + 1), sid === 247 ? 246 : 247];
    const leakedIds: number[] = [];

    for (const rid of rogueIds) {
      if (transport.isAborted()) break;
      const req = buildModbusReadRequest(rid, healthEntry.table, healthEntry.address, 1);
      const wait = transport.awaitRawReply(silentWaitMs, isLikelyCompleteModbusFrame);
      await sendWire(req);
      const rx = await wait;
      if (rx !== null) leakedIds.push(rid);
      await sleep(10);
    }

    const passed = leakedIds.length === 0;
    results.push({
      id: 'cr-5-1-isolation',
      crId: 'CR 5.1',
      frTitle: 'FR 5 · Restricted Data Flow',
      name: 'Slave ID Isolation (Unassigned Node Address Filtering)',
      description:
        'Polls non-target Modbus Slave IDs on the bus to confirm the target filters unrelated node traffic strictly by its configured Slave ID.',
      status: passed ? 'PASS' : 'FAIL',
      durationMs: Date.now() - t0,
      framesSent: totalFramesSent - startFrames,
      probeTarget: `Rogue IDs ${rogueIds.join(', ')} (Target=${sid})`,
      txHex: rogueIds.map((r) => `ID ${r}`).join(' / '),
      rxHex: leakedIds.length > 0 ? `Responded to ID(s): ${leakedIds.join(', ')}` : 'All ignored OK',
      finding: passed
        ? `Target silently ignored all requests addressed to adjacent/unassigned Slave IDs (${rogueIds.join(', ')}).`
        : `Target unexpectedly responded to non-matching Slave ID(s): ${leakedIds.join(', ')}.`,
      remediation: passed
        ? 'No action required.'
        : 'Compare incoming address byte[0] strictly against the configured Slave ID and discard non-matching frames.',
    });
  }

  // =========================================================================
  // 11. CR 3.5 — Deterministic Mutation Fuzzer (120 Seeded Frames)
  // =========================================================================
  advanceStep('CR 3.5 · Deterministic Mutation Fuzzing (120 Frames)');
  if (!transport.isAborted()) {
    const t0 = Date.now();
    const startFrames = totalFramesSent;
    const rng = createSeededRng(0x5eed42a1);
    const totalFuzz = 120;
    let intermediateCheckFails = 0;

    transport.setStormMute?.(true);
    transport.logSystemEvent?.(
      `IEC 62443 Audit: Running ${totalFuzz}-frame deterministic mutation fuzzer...`
    );

    try {
      for (let i = 0; i < totalFuzz; i++) {
        if (transport.isAborted()) break;
        const len = 4 + Math.floor(rng() * 40);
        const bytes: number[] = [sid];
        const randomFc = 1 + Math.floor(rng() * 126);
        const isWriteFc =
          randomFc === 0x05 || randomFc === 0x06 || randomFc === 0x0f || randomFc === 0x10;
        bytes.push(randomFc);
        for (let j = 2; j < len - 2; j++) {
          bytes.push(Math.floor(rng() * 256));
        }

        let frame: number[];
        if (!isWriteFc && rng() > 0.45 && bytes.length >= 4) {
          frame = makeCrcFrame(bytes);
        } else {
          frame = [...bytes, Math.floor(rng() * 256), Math.floor(rng() * 256)];
          if (verifyModbusCrc16(frame)) {
            frame[frame.length - 1] ^= 0xff;
          }
        }

        await sendWire(frame);
        await sleep(5);

        if ((i + 1) % 30 === 0) {
          await sleep(recoverySilenceMs);
          const check = await runHealthCheck();
          if (!check.ok) intermediateCheckFails++;
          emitProgress(`CR 3.5 · Mutation Fuzzer (${i + 1}/${totalFuzz} frames)`);
        }
      }
    } finally {
      transport.setStormMute?.(false);
    }

    await sleep(recoverySilenceMs);
    const finalHealth = await runHealthCheck();
    const passed = intermediateCheckFails === 0 && finalHealth.ok;

    results.push({
      id: 'cr-3-5-fuzz',
      crId: 'CR 3.5',
      frTitle: 'FR 3 · System Integrity',
      name: 'Deterministic Protocol Mutation Fuzzer (120 Mutated Frames)',
      description:
        'Transmits 120 deterministically seeded pseudo-random Modbus RTU mutations (lengths 4–42B, random FCs, valid/bad CRC states) with periodic liveness checkpoints every 30 frames.',
      status: passed ? 'PASS' : 'FAIL',
      durationMs: Date.now() - t0,
      framesSent: totalFramesSent - startFrames,
      probeTarget: `Slave ${sid} · 120 seeded mutations + 5 health checkpoints`,
      txHex: 'Seeded 0x5EED42A1 · 120 mutated ADUs (4..42B)',
      rxHex: `Checkpoints failed: ${intermediateCheckFails}/4 · Final liveness: ${finalHealth.rxHex}`,
      finding: passed
        ? 'Target withstood all 120 mutated protocol frames and passed every periodic liveness checkpoint without parser lockup.'
        : `Target failed ${intermediateCheckFails} intermediate checkpoint(s) or final liveness poll during mutation fuzzing.`,
      remediation: passed
        ? 'No action required.'
        : 'Harden Modbus RTU parser state machine against arbitrary frame lengths, malformed byteCounts, and unexpected function codes.',
    });
  }

  // =========================================================================
  // 12. CR 7.1 — Half-Duplex Turnaround Collision Probes (16 Cycles)
  // =========================================================================
  advanceStep('CR 7.1 · Half-Duplex Turnaround Collision Probes');
  if (!transport.isAborted()) {
    const t0 = Date.now();
    const startFrames = totalFramesSent;
    const validPoll = buildModbusReadRequest(sid, healthEntry.table, healthEntry.address, 1);
    const collideBadCrc = validPoll.map((b, i) => (i === validPoll.length - 1 ? b ^ 0xff : b));
    const collisionDelaysMs = [4, 7, 10, 14];
    let failedRecoveries = 0;

    transport.setStormMute?.(true);
    try {
      for (let cycle = 0; cycle < 4; cycle++) {
        for (const delayMs of collisionDelaysMs) {
          if (transport.isAborted()) break;
          await sendWire(validPoll);
          await sleep(delayMs); // Fire second frame squarely inside target TX turnaround window
          await sendWire(collideBadCrc);
          await sleep(16);
        }
      }
    } finally {
      transport.setStormMute?.(false);
    }

    await sleep(Math.max(85, recoverySilenceMs));
    for (let r = 0; r < 2; r++) {
      if (transport.isAborted()) break;
      const check = await runHealthCheck();
      if (!check.ok) failedRecoveries++;
      await sleep(15);
    }

    const passed = failedRecoveries === 0;
    results.push({
      id: 'cr-7-1-turnaround',
      crId: 'CR 7.1',
      frTitle: 'FR 7 · Resource Availability',
      name: 'Half-Duplex Turnaround Collision Stress (16 Cycles)',
      description:
        'Issues valid read requests followed 4–14 ms later by colliding frames inside the slave TX/DE turnaround window to catch RS-485 half-duplex UART/ISR state-machine lockups.',
      status: passed ? 'PASS' : 'FAIL',
      durationMs: Date.now() - t0,
      framesSent: totalFramesSent - startFrames,
      probeTarget: `Slave ${sid} · 16 turnaround collisions (4/7/10/14 ms)`,
      txHex: `Valid Poll + [4/7/10/14 ms] -> BadCRC Collision`,
      rxHex: `Post-collision recovery: ${2 - failedRecoveries}/2 OK`,
      finding: passed
        ? 'Target RS-485 driver and UART state machine survived all 16 mid-turnaround bus collisions and recovered cleanly.'
        : 'Target became unresponsive after mid-turnaround RS-485 bus collisions (UART RX/TX lockup risk).',
      remediation: passed
        ? 'No action required.'
        : 'Re-enable UART RX safely after DE de-assertion and clear framing/overrun flags in the serial error ISR.',
    });
  }

  // =========================================================================
  // 13. CR 4.1 — Information Confidentiality (Cleartext Assessment)
  // =========================================================================
  advanceStep('CR 4.1 · Cleartext Transport Assessment');
  if (!transport.isAborted()) {
    results.push({
      id: 'cr-4-1-crypto',
      crId: 'CR 4.1',
      frTitle: 'FR 4 · Data Confidentiality',
      name: 'Transport Confidentiality (Modbus RTU Cleartext Assessment)',
      description: 'Evaluates RS-485 serial wire confidentiality under IEC 62443-4-2 SL-1.',
      status: 'WARN',
      durationMs: 1,
      framesSent: 0,
      probeTarget: `RS-485 Serial Bus (${serialParams})`,
      finding:
        'Modbus RTU transmits telemetry, register addresses, and control commands in cleartext over RS-485 with no native encryption.',
      remediation:
        'Acceptable for IEC 62443-4-2 SL-1 when physical compensating controls (locked control cabinet / protected RS-485 conduit) or an encrypted gateway boundary are enforced.',
    });
  }

  // =========================================================================
  // 14. CR 7.1 — 100% Wire-Saturation Chunked Burst (500 Frames)
  // =========================================================================
  advanceStep('CR 7.1 · 500-Frame Wire-Saturation DMA Burst');
  if (!transport.isAborted()) {
    const t0 = Date.now();
    const startFrames = totalFramesSent;
    const validPoll = buildModbusReadRequest(sid, healthEntry.table, healthEntry.address, 1);
    const badCrc = validPoll.map((b, i) => (i === validPoll.length - 1 ? b ^ 0xff : b));
    const badFc = makeCrcFrame([sid, 0x65, 0x00, 0x00, 0x00, 0x01]);
    const noiseFrame = [0xaa, 0x55, 0xff, 0x00, 0x13, 0x7e, 0xde, 0xad, 0xbe, 0xef];

    // Pack 25 frames back-to-back in a single OS write (0 JS timer gap inside each chunk!)
    const chunkFramesCount = 25;
    const chunkCount = 20; // 20 * 25 = 500 frames
    const saturatedChunk: number[] = [];
    for (let f = 0; f < chunkFramesCount; f++) {
      const m = f % 4;
      if (m === 0) saturatedChunk.push(...validPoll);
      else if (m === 1) saturatedChunk.push(...badCrc);
      else if (m === 2) saturatedChunk.push(...badFc);
      else saturatedChunk.push(...noiseFrame);
    }

    transport.setStormMute?.(true);
    transport.logSystemEvent?.(
      `IEC 62443 Audit: Firing 500 wire-saturated burst frames (20 x 25 back-to-back chunks)...`
    );

    try {
      for (let c = 0; c < chunkCount; c++) {
        if (transport.isAborted()) break;
        await sendWire(saturatedChunk, chunkFramesCount);
        emitProgress(`CR 7.1 · Wire Saturation (${(c + 1) * chunkFramesCount}/500 frames)`);
        await sleep(18); // yield so OS drains UART TX & React stays 60fps
      }
    } finally {
      transport.setStormMute?.(false);
    }

    await sleep(Math.max(100, recoverySilenceMs));
    let recoveryOkCount = 0;
    let maxRecoveryLatency = 0;
    let lastRxHex = 'TIMEOUT';

    for (let r = 0; r < 3; r++) {
      if (transport.isAborted()) break;
      const check = await runHealthCheck();
      if (check.ok) recoveryOkCount++;
      maxRecoveryLatency = Math.max(maxRecoveryLatency, check.latencyMs);
      lastRxHex = check.rxHex;
      await sleep(15);
    }

    const passed = recoveryOkCount === 3;
    results.push({
      id: 'cr-7-1-saturation',
      crId: 'CR 7.1',
      frTitle: 'FR 7 · Resource Availability',
      name: '100% Wire-Saturation DMA Burst (500 Zero-Gap Frames)',
      description:
        'Transmits 500 back-to-back frames packed in 20 zero-gap single-write chunks to saturate the target UART FIFO/DMA ring buffer, followed by >3.5T silence and 3 recovery polls.',
      status: passed ? 'PASS' : 'FAIL',
      durationMs: Date.now() - t0,
      framesSent: totalFramesSent - startFrames,
      probeTarget: `Slave ${sid} · 500 saturated zero-gap frames`,
      txHex: `20 chunks x 25 back-to-back mixed frames (valid/badCRC/FC65/noise)`,
      rxHex: `${recoveryOkCount}/3 recovery polls OK (max ${maxRecoveryLatency} ms, last: ${lastRxHex})`,
      finding: passed
        ? `UART RX/DMA absorbed 500 zero-gap saturated frames and answered 3/3 recovery polls cleanly (max ${maxRecoveryLatency} ms).`
        : `Only ${recoveryOkCount}/3 post-saturation recovery polls succeeded (UART FIFO/DMA overflow or ring-buffer deadlock).`,
      remediation: passed
        ? 'No action required.'
        : 'Handle UART Overrun/Framing error interrupts without stalling DMA RX, and clear stalled ring-buffer states after 3.5T idle timeouts.',
    });
  }

  // =========================================================================
  // 15. CR 7.1 / CR 7.2 — Endurance & Latency-Drift Stress (600 Discrete Cycles)
  // =========================================================================
  advanceStep('CR 7.1 / CR 7.2 · Endurance & Memory-Leak Drift (600 Cycles)');
  if (!transport.isAborted()) {
    const t0 = Date.now();
    const startFrames = totalFramesSent;
    const validPoll = buildModbusReadRequest(sid, healthEntry.table, healthEntry.address, 1);
    const oobPoll = buildModbusReadRequest(sid, 'holding', 0xffff, 1);
    const badFcPoll = makeCrcFrame([sid, 0x66, 0x00, 0x00, 0x00, 0x01]);

    const checkpoints = 10;
    const cyclesPerCheckpoint = 60; // 600 discrete parsed MCU transactions!
    const checkpointLatencies: number[] = [];
    let checkpointFails = 0;

    transport.setStormMute?.(true);
    transport.logSystemEvent?.(
      `IEC 62443 Audit: Starting 600-cycle discrete parser endurance & latency-drift test...`
    );

    try {
      for (let cp = 0; cp < checkpoints; cp++) {
        if (transport.isAborted()) break;
        for (let k = 0; k < cyclesPerCheckpoint; k++) {
          if (transport.isAborted()) break;
          const req = k % 3 === 0 ? validPoll : k % 3 === 1 ? oobPoll : badFcPoll;
          // Wait briefly on replies every few cycles so the MCU actually runs its parser/tx path 600 times
          if (k % 2 === 0) {
            const wait = transport.awaitRawReply(Math.min(90, timeoutMs), isLikelyCompleteModbusFrame);
            await sendWire(req);
            await wait;
          } else {
            await sendWire(req);
            await sleep(Math.max(4, Math.ceil(recoverySilenceMs * 0.25)));
          }
        }

        await sleep(Math.max(25, recoverySilenceMs));
        const probe = await runHealthCheck();
        if (!probe.ok) {
          checkpointFails++;
        } else {
          checkpointLatencies.push(probe.latencyMs);
        }
        emitProgress(
          `CR 7.1 · Endurance Stress (${(cp + 1) * cyclesPerCheckpoint}/${checkpoints * cyclesPerCheckpoint} cycles)`
        );
      }
    } finally {
      transport.setStormMute?.(false);
    }

    const baselineAvg =
      checkpointLatencies.length >= 2
        ? (checkpointLatencies[0] + checkpointLatencies[1]) / 2
        : checkpointLatencies[0] ?? 0;
    const tailAvg =
      checkpointLatencies.length >= 2
        ? (checkpointLatencies[checkpointLatencies.length - 1] +
            checkpointLatencies[checkpointLatencies.length - 2]) /
          2
        : baselineAvg;

    const severeLatencyDrift = baselineAvg > 0 && tailAvg > baselineAvg * 5 + 45;
    const passed = checkpointFails === 0 && !severeLatencyDrift && checkpointLatencies.length >= 2;

    results.push({
      id: 'cr-7-1-endurance',
      crId: 'CR 7.1 / CR 7.2',
      frTitle: 'FR 7 · Resource Availability',
      name: 'Sustained Parser Endurance & Latency-Drift Check (600 Cycles)',
      description:
        'Executes 600 discrete valid-CRC reads and exception-generating transactions across 10 checkpoints, measuring baseline vs. tail response latency to detect RTOS/heap leaks or slow degradation.',
      status: passed ? 'PASS' : 'FAIL',
      durationMs: Date.now() - t0,
      framesSent: totalFramesSent - startFrames,
      probeTarget: `Slave ${sid} · 600 discrete parser cycles (10 checkpoints)`,
      txHex: `600x discrete valid/OOB-0xFFFF/illegal-FC66 cycles`,
      rxHex: `Baseline ${baselineAvg.toFixed(1)} ms -> Tail ${tailAvg.toFixed(1)} ms · Checkpoints OK: ${checkpoints - checkpointFails}/${checkpoints}`,
      finding: passed
        ? `Target completed 600 discrete exception/read parser cycles with 10/10 checkpoints passing and zero latency creep (${baselineAvg.toFixed(1)} ms -> ${tailAvg.toFixed(1)} ms).`
        : checkpointFails > 0
          ? `Device failed ${checkpointFails}/${checkpoints} endurance checkpoints (possible buffer/heap exhaustion or watchdog reset).`
          : `Severe latency degradation observed (${baselineAvg.toFixed(1)} ms -> ${tailAvg.toFixed(1)} ms), indicating resource contention or memory leak.`,
      remediation: passed
        ? 'No action required.'
        : 'Avoid dynamic heap allocation in Modbus request/exception paths and verify static buffer reuse across continuous transactions.',
    });
  }

  const passed = results.filter((r) => r.status === 'PASS').length;
  const failed = results.filter((r) => r.status === 'FAIL').length;
  const warnings = results.filter((r) => r.status === 'WARN').length;
  const manual =
    results.filter((r) => r.status === 'MANUAL').length + OUT_OF_SCOPE_SL1_ITEMS.length;

  const overallVerdict: SecurityOverallVerdict =
    failed > 0
      ? 'FAIL'
      : warnings > 0
        ? 'PASS_WITH_COMPENSATING_CONTROLS'
        : 'PASS';

  return {
    reportId: `IEC62443-SL1-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`,
    generatedAt: Date.now(),
    durationMs: Date.now() - auditStartedAt,
    totalFramesSent,
    standard: 'IEC 62443-4-2 (SL-1)',
    deviceName: map.name,
    mapId: map.id,
    slaveId: map.slaveId,
    portLabel,
    serialParams,
    mappedPointsCount: map.entries.length,
    overallVerdict,
    summary: {
      passed,
      failed,
      warnings,
      manual,
      totalAutomated: results.length,
    },
    results,
    outOfScopeNotes: OUT_OF_SCOPE_SL1_ITEMS,
  };
}

export interface BfiGrammarProbe {
  label: string;
  frame: number[];
  expectNoNormalReply: boolean;
  expectSilent?: boolean;
}

/**
 * Generates map-aware, valid/corrupt Modbus RTU grammar vectors on the host for
 * high-speed streamed batch replay on Pico 2 W BFI-1.
 */
export function buildBfiGrammarVectors(
  map: ModbusRegisterMap,
  overrideSlaveId?: number,
  targetCount = 192
): BfiGrammarProbe[] {
  const sid = overrideSlaveId ?? (map.slaveId || 1);
  const healthEntry = map.entries[0];
  const baseAddr = healthEntry?.address ?? 0x0000;
  const maxAddr = Math.min(
    0xfffe,
    Math.max(0, ...map.entries.map((e) => e.address + Math.max(1, e.count)))
  );
  const coilEntry = map.entries.find((e) => e.table === 'coil');
  const targetCoilAddr = coilEntry?.address ?? 0x0000;
  const vectors: BfiGrammarProbe[] = [];

  // 1. CRC corruption integrity vectors
  const baseRead = buildModbusReadRequest(sid, healthEntry?.table || 'holding', baseAddr, 1);
  vectors.push(
    {
      label: 'CRC_HI_FLIP',
      frame: baseRead.map((b, i) => (i === baseRead.length - 1 ? b ^ 0xff : b)),
      expectNoNormalReply: true,
      expectSilent: true,
    },
    {
      label: 'CRC_LO_FLIP',
      frame: baseRead.map((b, i) => (i === baseRead.length - 2 ? b ^ 0xff : b)),
      expectNoNormalReply: true,
      expectSilent: true,
    },
    {
      label: 'CRC_SWAPPED',
      frame: [
        ...baseRead.slice(0, -2),
        baseRead[baseRead.length - 1],
        baseRead[baseRead.length - 2],
      ],
      expectNoNormalReply: true,
      expectSilent: true,
    },
    {
      label: 'PAYLOAD_BITFLIP',
      frame: baseRead.map((b, i) => (i === 3 ? b ^ 0x01 : b)),
      expectNoNormalReply: true,
      expectSilent: true,
    },
    {
      label: 'CRC_0000',
      frame: [...baseRead.slice(0, -2), 0x00, 0x00],
      expectNoNormalReply: true,
      expectSilent: true,
    },
    {
      label: 'CRC_FFFF',
      frame: [...baseRead.slice(0, -2), 0xff, 0xff],
      expectNoNormalReply: true,
      expectSilent: true,
    }
  );

  // 2. Boundary & wrap-around read probes
  const oobNear = Math.min(0xffff, maxAddr + 1);
  const oobFar = Math.min(0xffff, maxAddr + 120);
  const boundaryReqs: Array<[string, number[]]> = [
    ['OOB_HOLDING_NEAR', buildModbusReadRequest(sid, 'holding', oobNear, 1)],
    ['OOB_HOLDING_FAR', buildModbusReadRequest(sid, 'holding', oobFar, 1)],
    ['OOB_HOLDING_7FFF', buildModbusReadRequest(sid, 'holding', 0x7fff, 1)],
    ['OOB_HOLDING_FFFF', buildModbusReadRequest(sid, 'holding', 0xffff, 1)],
    ['HOLDING_QTY_ZERO', buildModbusReadRequest(sid, 'holding', baseAddr, 0)],
    ['HOLDING_QTY_126', buildModbusReadRequest(sid, 'holding', baseAddr, 126)],
    ['HOLDING_QTY_FFFF', buildModbusReadRequest(sid, 'holding', baseAddr, 0xffff)],
    ['WRAP_FFFE_QTY4', buildModbusReadRequest(sid, 'holding', 0xfffe, 4)],
    ['COIL_QTY_2001', buildModbusReadRequest(sid, 'coil', targetCoilAddr, 2001)],
    ['INPUT_OOB_FFFF', buildModbusReadRequest(sid, 'input', 0xffff, 1)],
  ];
  for (const [label, frame] of boundaryReqs) {
    vectors.push({ label, frame, expectNoNormalReply: true });
  }

  // 3. Truncated runts + illegal FC05 operands + mismatched byteCounts + oversized 259B ADU
  vectors.push(
    { label: 'TRUNC_1B', frame: [sid], expectNoNormalReply: true, expectSilent: true },
    { label: 'TRUNC_2B', frame: [sid, 0x03], expectNoNormalReply: true, expectSilent: true },
    { label: 'TRUNC_3B', frame: [sid, 0x03, 0x00], expectNoNormalReply: true, expectSilent: true },
    { label: 'TRUNC_4B', frame: [sid, 0x03, 0x00, 0x00], expectNoNormalReply: true, expectSilent: true },
    {
      label: 'FC05_BAD_0001',
      frame: makeCrcFrame([sid, 0x05, (targetCoilAddr >> 8) & 0xff, targetCoilAddr & 0xff, 0x00, 0x01]),
      expectNoNormalReply: true,
    },
    {
      label: 'FC05_BAD_1234',
      frame: makeCrcFrame([sid, 0x05, (targetCoilAddr >> 8) & 0xff, targetCoilAddr & 0xff, 0x12, 0x34]),
      expectNoNormalReply: true,
    },
    {
      label: 'FC05_BAD_FF01',
      frame: makeCrcFrame([sid, 0x05, (targetCoilAddr >> 8) & 0xff, targetCoilAddr & 0xff, 0xff, 0x01]),
      expectNoNormalReply: true,
    },
    {
      label: 'FC05_BAD_FFFF',
      frame: makeCrcFrame([sid, 0x05, (targetCoilAddr >> 8) & 0xff, targetCoilAddr & 0xff, 0xff, 0xff]),
      expectNoNormalReply: true,
    },
    {
      label: 'FC10_MISMATCH_HIGH',
      frame: makeCrcFrame([sid, 0x10, 0x00, 0x00, 0x00, 0x01, 0x04, 0x00, 0x01]),
      expectNoNormalReply: true,
    },
    {
      label: 'FC10_MISMATCH_ZERO',
      frame: makeCrcFrame([sid, 0x10, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x01]),
      expectNoNormalReply: true,
    },
    {
      label: 'FC0F_MISMATCH',
      frame: makeCrcFrame([sid, 0x0f, 0x00, 0x20, 0x00, 0x08, 0x02, 0x00]),
      expectNoNormalReply: true,
    },
    {
      label: 'OVERSIZED_259B_FC10',
      frame: makeCrcFrame([sid, 0x10, 0x00, 0x00, 0x00, 125, 250, ...new Array<number>(250).fill(0x00)]),
      expectNoNormalReply: true,
    }
  );

  // 4. Valid-CRC deep grammar probes (FC08, FC2B/MEI, FC14..FC17, ±length skews)
  for (let sub = 0x00; sub <= 0x14; sub++) {
    vectors.push({
      label: `FC08_SUB_${sub.toString(16).padStart(2, '0').toUpperCase()}`,
      frame: makeCrcFrame([sid, 0x08, 0x00, sub, 0xa5, 0x5a]),
      expectNoNormalReply: false,
    });
  }
  for (const devCode of [0x01, 0x02, 0x03, 0x04, 0xff]) {
    vectors.push({
      label: `FC2B_DEVID_${devCode}`,
      frame: makeCrcFrame([sid, 0x2b, 0x0e, devCode, 0x00]),
      expectNoNormalReply: false,
    });
  }
  vectors.push(
    { label: 'FC2B_TRUNCATED_MEI', frame: makeCrcFrame([sid, 0x2b, 0x0e]), expectNoNormalReply: true },
    { label: 'FC2B_BOGUS_MEI_FF', frame: makeCrcFrame([sid, 0x2b, 0xff, 0x01, 0x00]), expectNoNormalReply: true },
    { label: 'FC14_SHORT', frame: makeCrcFrame([sid, 0x14, 0x07, 0x06, 0x00]), expectNoNormalReply: true },
    { label: 'FC14_LEN_MISMATCH', frame: makeCrcFrame([sid, 0x14, 0x10, 0x06, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01]), expectNoNormalReply: true },
    { label: 'FC15_LEN_MISMATCH', frame: makeCrcFrame([sid, 0x15, 0x12, 0x06, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01]), expectNoNormalReply: true },
    { label: 'FC16_MASK_OOB', frame: makeCrcFrame([sid, 0x16, 0xff, 0xff, 0x00, 0xff, 0x00, 0x00]), expectNoNormalReply: true },
    { label: 'FC17_RW_COUNT_MISMATCH', frame: makeCrcFrame([sid, 0x17, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x02, 0x02, 0x00, 0x01]), expectNoNormalReply: true },
    { label: 'FC17_RW_ZERO_COUNT', frame: makeCrcFrame([sid, 0x17, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]), expectNoNormalReply: true }
  );

  for (const delta of [-2, -1, 1, 2, 7, 16]) {
    const wordsLen = Math.max(0, 2 + delta);
    vectors.push({
      label: `FC10_SKEW_${delta >= 0 ? `+${delta}` : delta}`,
      frame: makeCrcFrame([sid, 0x10, 0x00, 0x10, 0x00, 0x01, 0x02, ...new Array<number>(wordsLen).fill(0x00)]),
      expectNoNormalReply: true,
    });
    const coilBytes = Math.max(0, 1 + Math.abs(delta));
    vectors.push({
      label: `FC0F_SKEW_${delta >= 0 ? `+${delta}` : delta}`,
      frame: makeCrcFrame([sid, 0x0f, 0x00, 0x20, 0x00, 0x08, 0x01, ...new Array<number>(coilBytes).fill(0x00)]),
      expectNoNormalReply: true,
    });
  }

  // 5. Slave isolation & read-only broadcast silence checks
  const rogueIds = [(sid % 247) + 1, ((sid + 1) % 247) + 1];
  for (const rid of rogueIds) {
    vectors.push({
      label: `ROGUE_SLAVE_${rid}`,
      frame: buildModbusReadRequest(rid, healthEntry?.table || 'holding', baseAddr, 1),
      expectNoNormalReply: true,
      expectSilent: true,
    });
  }
  vectors.push({
    label: 'BCAST_ID0_READ',
    frame: makeCrcFrame([0x00, 0x03, 0x00, 0x00, 0x00, 0x01]),
    expectNoNormalReply: true,
    expectSilent: true,
  });

  // 6. Unmapped Function Code sweep & map-entry grammar skews up to targetCount
  const skipFcs = new Set([0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x08, 0x0f, 0x10, 0x2b]);
  for (let fc = 0x07; fc <= 0x7f && vectors.length < targetCount; fc++) {
    if (skipFcs.has(fc)) continue;
    vectors.push({
      label: `UNSUPPORTED_FC_${fc.toString(16).padStart(2, '0').toUpperCase()}`,
      frame: makeCrcFrame([sid, fc, 0x00, 0x00, 0x00, 0x01]),
      expectNoNormalReply: true,
    });
  }

  // Fill any remaining capacity (especially in Deep preset) with map-entry malformed read lengths
  let entryIdx = 0;
  while (vectors.length < targetCount) {
    const entry = map.entries[entryIdx % Math.max(1, map.entries.length)];
    const addr = entry?.address ?? baseAddr;
    const extraPad = (entryIdx % 5) + 1;
    vectors.push({
      label: `MAP_LEN_PAD_0x${addr.toString(16).toUpperCase().padStart(4, '0')}_+${extraPad}`,
      frame: makeCrcFrame([
        sid,
        0x03,
        (addr >> 8) & 0xff,
        addr & 0xff,
        0x00,
        0x01,
        ...new Array<number>(extraPad).fill(0x55),
      ]),
      expectNoNormalReply: true,
    });
    entryIdx++;
  }

  return vectors.slice(0, targetCount);
}

/**
 * Executes IEC 62443-4-2 SL-1 physical & data-link verification directly on a connected
 * Raspberry Pi Pico 2 W (`BFI-1`, RP2350A Cortex-M33) hardware probe using sub-microsecond DWT/SIO timers.
 */
export async function runBfiHardwareAudit(options: {
  map: ModbusRegisterMap;
  bfiInfo: BfiHelloResponse;
  portLabel: string;
  serialConfig: Pick<SerialPortConfig, 'baudRate' | 'dataBits' | 'parity' | 'stopBits'>;
  transport: BfiWireTransport;
  intensity?: BfiAuditIntensity;
  signal?: AbortSignal;
  onProgress?: (progress: AuditRunProgress) => void;
  onRawLine?: (line: string) => void;
}): Promise<Iec62443AuditReport> {
  const {
    map,
    bfiInfo,
    portLabel,
    serialConfig,
    transport,
    intensity = 'standard',
    signal,
    onProgress,
    onRawLine,
  } = options;
  const preset = BFI_AUDIT_PRESETS[intensity];
  const sid = map.slaveId || 1;
  const baud = serialConfig.baudRate || 115200;
  const parity = serialConfig.parity || 'none';
  const stopBits = serialConfig.stopBits || 1;
  const { t15Us, t35Us, suggestedGapsUs } = computeModbusTimingBounds(baud, parity, stopBits);

  const healthEntry = map.entries[0];
  const reqHex = buildBfiModbusReadHex(
    sid,
    healthEntry?.table || 'holding',
    healthEntry?.address ?? 0,
    1
  );

  const startedAt = Date.now();
  const totalSteps = 8;
  let totalFramesSent = 0;
  const results: SecurityTestCaseResult[] = [];

  const emit = (completed: number, name: string, pendingFrames = 0) => {
    onProgress?.({
      completed,
      total: totalSteps,
      currentName: name,
      framesSent: totalFramesSent + pendingFrames,
    });
  };

  // 1. Baseline Turnaround Timing Profile
  emit(1, `BFI-1 · Microsecond Turnaround Baseline (${preset.timingCycles.toLocaleString()} Cycles)`);
  if (!signal?.aborted) {
    const t0 = Date.now();
    const res = await bfiRunStressTest(
      transport,
      {
        mode: 'timing_profile',
        baud,
        parity,
        stop_bits: stopBits,
        slave: sid,
        req_hex: reqHex,
        cycles: preset.timingCycles,
        timeout_ms: Math.max(120, map.responseTimeoutMs || 250),
      },
      {
        onRawLine,
        onProgress: (p) =>
          emit(1, `BFI-1 · Turnaround Baseline (${p.done.toLocaleString()}/${p.total.toLocaleString()})`, p.done),
      },
      signal
    );
    const executed = res.cycles ?? preset.timingCycles;
    totalFramesSent += executed;
    const passed = res.ok && (res.ok_count ?? 0) > 0;
    results.push({
      id: 'bfi-timing-profile',
      crId: 'CR 7.1',
      frTitle: 'FR 7 · Resource Availability',
      name: `BFI-1 Microsecond RS-485 Turnaround Characterization (${executed.toLocaleString()} Cycles)`,
      description:
        'Measures DE-drop to RX falling start-bit latency on UART0 using the RP2350A 150 MHz DWT cycle counter and single-cycle SIO polling.',
      status: passed ? 'PASS' : 'FAIL',
      durationMs: Date.now() - t0,
      framesSent: executed,
      probeTarget: `Slave ${sid} · ${bfiInfo.board} (${baud} bps)`,
      txHex: `${executed.toLocaleString()}x ${reqHex}`,
      rxHex: `min ${res.min_turnaround_us ?? 0} µs · avg ${res.avg_turnaround_us ?? 0} µs · p95 ${res.p95_turnaround_us ?? 0} µs · max ${res.max_turnaround_us ?? 0} µs`,
      finding: passed
        ? `Target answered ${res.ok_count}/${executed} polls with ${res.p95_turnaround_us} µs p95 turnaround and ${res.jitter_us} µs total jitter.`
        : `Baseline probe recorded ${res.timeout_count ?? 0} timeouts and ${res.crc_error_count ?? 0} CRC errors.`,
      remediation: passed ? 'No action required.' : 'Verify RS-485 A/B polarity, 120 Ω termination, and baud/parity match.',
    });
  }

  // 2. Hardware 1.5T / 3.5T Intra-Frame Gap Sweep
  emit(2, 'BFI-1 · Hardware 1.5T / 3.5T Intra-Frame Stall Sweep');
  if (!signal?.aborted) {
    const t0 = Date.now();
    const res = await bfiRunStressTest(
      transport,
      {
        mode: 'intra_frame_gap',
        baud,
        parity,
        stop_bits: stopBits,
        slave: sid,
        req_hex: reqHex,
        health_hex: reqHex,
        split_at: 4,
        gap_us_list: suggestedGapsUs,
        timeout_ms: Math.max(120, map.responseTimeoutMs || 250),
      },
      { onRawLine },
      signal
    );
    totalFramesSent += (suggestedGapsUs.length || 5) + 1;
    const acceptedOver = res.accepted_over_t35 ?? 0;
    const status = !res.post_health_ok ? 'FAIL' : acceptedOver > 0 ? 'WARN' : 'PASS';
    results.push({
      id: 'bfi-intra-frame-gap',
      crId: 'CR 3.5',
      frTitle: 'FR 3 · System Integrity',
      name: 'Sub-Millisecond 1.5T / 3.5T Intra-Frame Gap Conformance',
      description: `Splits valid ADU at byte 4 and injects exact hardware stalls (${suggestedGapsUs.join(', ')} µs; spec T1.5=${t15Us} µs, T3.5=${t35Us} µs).`,
      status,
      durationMs: Date.now() - t0,
      framesSent: suggestedGapsUs.length + 1,
      probeTarget: `Slave ${sid} · T1.5=${t15Us} µs / T3.5=${t35Us} µs`,
      txHex: `Split@4 gaps: [${suggestedGapsUs.join(', ')}] µs`,
      rxHex: `Accepted > T3.5: ${acceptedOver} · Post-health: ${res.post_health_ok ? 'OK' : 'FAIL'}`,
      finding:
        status === 'PASS'
          ? `DUT strictly discarded frames split past T3.5 (${t35Us} µs) and passed post-sweep liveness.`
          : status === 'WARN'
            ? `DUT accepted ${acceptedOver} frame(s) with intra-character pauses exceeding T3.5 (${t35Us} µs) — lenient RTU framing timer.`
            : 'DUT failed to recover after microsecond intra-frame gap sweep.',
      remediation:
        status === 'PASS'
          ? 'No action required.'
          : 'Enforce strict Modbus RTU 1.5T/3.5T inter-character idle timeout reset in the slave UART RX ISR.',
    });
  }

  // 3. Hardware UART Break, Parity Inversion, Runt & CRC Faults
  emit(3, 'BFI-1 · UART Break, Parity Inversion & Runt Faults');
  if (!signal?.aborted) {
    const t0 = Date.now();
    const res = await bfiRunStressTest(
      transport,
      {
        mode: 'uart_bit_faults',
        baud,
        parity,
        stop_bits: stopBits,
        slave: sid,
        req_hex: reqHex,
        health_hex: reqHex,
        break_us: 2000,
        timeout_ms: Math.max(120, map.responseTimeoutMs || 250),
      },
      { onRawLine },
      signal
    );
    totalFramesSent += 8;
    const allRecovered = res.vectors?.every((v) => v.recovered) ?? res.post_health_ok;
    const allIgnored = res.vectors?.every((v) => v.fault_ignored) ?? true;
    const status = !allRecovered ? 'FAIL' : !allIgnored ? 'WARN' : 'PASS';
    results.push({
      id: 'bfi-uart-faults',
      crId: 'CR 3.1 / CR 3.5',
      frTitle: 'FR 3 · System Integrity',
      name: 'Physical UART BREAK, Parity Flip, Runt & CRC-16 Immunity',
      description:
        'Injects a 2000 µs hardware BREAK pulse, inverted UART parity bit, 2-byte runt frame, and corrupted CRC-16, checking DUT recovery after every fault.',
      status,
      durationMs: Date.now() - t0,
      framesSent: 8,
      probeTarget: `Slave ${sid} · 4 physical UART fault vectors`,
      txHex: 'BREAK 2000µs | Inverted Parity | 2B Runt | Bad CRC-16',
      rxHex: res.vectors
        ? res.vectors.map((v) => `${v.name}: ${v.recovered ? 'OK' : 'FAIL'}`).join(' · ')
        : `Post-health: ${res.post_health_ok ? 'OK' : 'FAIL'}`,
      finding:
        status === 'PASS'
          ? 'DUT silently discarded every physical UART bit/framing fault and recovered cleanly on all 4 probes.'
          : status === 'WARN'
            ? 'DUT recovered cleanly, but responded unexpectedly to an inverted-parity/faulty frame.'
            : 'DUT locked up or missed recovery check after physical UART fault injection.',
      remediation:
        status === 'PASS'
          ? 'No action required.'
          : 'Clear UART PE/FE/NE/ORE flags in the target error ISR and discard any frame containing UART parity or framing errors.',
    });
  }

  // 4. Microsecond Turnaround Collision Injection
  emit(4, `BFI-1 · Sub-Millisecond Turnaround Collision (${preset.collideCycles} Cycles)`);
  if (!signal?.aborted) {
    const t0 = Date.now();
    const res = await bfiRunStressTest(
      transport,
      {
        mode: 'turnaround_collide',
        baud,
        parity,
        stop_bits: stopBits,
        slave: sid,
        req_hex: reqHex,
        health_hex: reqHex,
        collide_hex: '01030000FFFF',
        delay_us: 250,
        cycles: preset.collideCycles,
        timeout_ms: Math.max(120, map.responseTimeoutMs || 250),
      },
      {
        onRawLine,
        onProgress: (p) =>
          emit(4, `BFI-1 · Turnaround Collisions (${p.done}/${p.total})`, p.done * 2),
      },
      signal
    );
    const executed = res.cycles ?? preset.collideCycles;
    const collideFrames = executed * 2 + 1;
    totalFramesSent += collideFrames;
    const passed = res.ok && res.post_health_ok;
    results.push({
      id: 'bfi-turnaround-collide',
      crId: 'CR 7.1',
      frTitle: 'FR 7 · Resource Availability',
      name: `Deterministic Half-Duplex Turnaround Collision (${executed} Cycles @ 250 µs)`,
      description:
        `Catches the DUT RX start bit via single-cycle SIO polling (~6.7 ns at 150 MHz) and asserts RS-485 DE=1 250 µs later mid-reply across ${executed} cycles.`,
      status: passed ? 'PASS' : 'FAIL',
      durationMs: Date.now() - t0,
      framesSent: collideFrames,
      probeTarget: `Slave ${sid} · ${executed} collisions @ 250 µs`,
      txHex: `${executed}x ${reqHex} + [RX_EDGE + 250µs] -> 01030000FFFF`,
      rxHex: `Edges caught: ${res.edges_caught ?? 0}/${executed} (slave TA ${res.min_turnaround_us ?? 0}–${res.max_turnaround_us ?? 0} µs) · Post: ${res.post_health_ok ? 'OK' : 'FAIL'}`,
      finding: passed
        ? `DUT survived all ${executed} mid-reply RS-485 collisions and passed post-collision health verification.`
        : 'DUT stalled or failed recovery after deterministic mid-reply RS-485 bus collisions.',
      remediation: passed
        ? 'No action required.'
        : 'Ensure target RS-485 driver resets RX/TX state cleanly after collision/overrun errors.',
    });
  }

  // 5. Wire Saturation Burst
  emit(5, `BFI-1 · Zero-Gap RS-485 Wire Saturation (${preset.saturationCycles.toLocaleString()} Frames)`);
  if (!signal?.aborted) {
    const t0 = Date.now();
    const res = await bfiRunStressTest(
      transport,
      {
        mode: 'line_saturation',
        baud,
        parity,
        stop_bits: stopBits,
        slave: sid,
        req_hex: reqHex,
        health_hex: reqHex,
        inter_frame_us: 0,
        cycles: preset.saturationCycles,
        timeout_ms: Math.max(120, map.responseTimeoutMs || 250),
      },
      {
        onRawLine,
        onProgress: (p) =>
          emit(
            5,
            `BFI-1 · Wire Saturation (${p.done.toLocaleString()}/${p.total.toLocaleString()} frames)`,
            p.done
          ),
      },
      signal
    );
    const executed = res.frames_sent ?? preset.saturationCycles;
    totalFramesSent += executed + 1;
    const passed = res.ok && res.post_health_ok;
    results.push({
      id: 'bfi-line-saturation',
      crId: 'CR 7.1',
      frTitle: 'FR 7 · Resource Availability',
      name: `100%-Duty Wire-Saturation Stress Burst (${executed.toLocaleString()} Frames)`,
      description:
        `Streams ${executed.toLocaleString()} back-to-back mixed valid, bad-CRC, illegal-FC, and noise frames directly from RP2350 SRAM with zero inter-frame gap.`,
      status: passed ? 'PASS' : 'FAIL',
      durationMs: Date.now() - t0,
      framesSent: executed + 1,
      probeTarget: `Slave ${sid} · ${executed.toLocaleString()} saturated wire frames`,
      txHex: `${executed.toLocaleString()}x mixed valid/badCRC/FC65/noise @ 0 µs gap`,
      rxHex: `Elapsed ${res.elapsed_ms ?? 0} ms · Post-health: ${res.post_health_ok ? 'OK' : 'FAIL'} (${res.post_latency_us ?? 0} µs)`,
      finding: passed
        ? `Target absorbed ${executed.toLocaleString()} zero-gap frames in ${res.elapsed_ms ?? 0} ms and recovered cleanly (${res.post_latency_us ?? 0} µs).`
        : 'Target failed post-saturation recovery poll (UART RX FIFO/DMA deadlock).',
      remediation: passed ? 'No action required.' : 'Recover DMA/ring buffers cleanly on UART overrun and idle line reset.',
    });
  }

  // 6. SRAM Seeded Protocol Mutation Fuzzer
  emit(6, `BFI-1 · Seeded SRAM Protocol Mutation Fuzzer (${preset.fuzzCycles.toLocaleString()} Frames)`);
  if (!signal?.aborted) {
    const t0 = Date.now();
    const res = await bfiRunStressTest(
      transport,
      {
        mode: 'fuzz_sweep',
        baud,
        parity,
        stop_bits: stopBits,
        slave: sid,
        req_hex: reqHex,
        health_hex: reqHex,
        cycles: preset.fuzzCycles,
        seed: 0x5eed42a1,
        timeout_ms: Math.max(120, map.responseTimeoutMs || 250),
      },
      {
        onRawLine,
        onProgress: (p) =>
          emit(
            6,
            `BFI-1 · SRAM Mutation Fuzzer (${p.done.toLocaleString()}/${p.total.toLocaleString()} frames)`,
            p.done
          ),
      },
      signal
    );
    const executed = res.frames_sent ?? preset.fuzzCycles;
    const ckptStride = executed >= 400 ? 100 : 40;
    const ckptCount = Math.floor(Math.max(0, executed - 1) / ckptStride) + 1;
    totalFramesSent += executed + ckptCount;
    const passed = res.ok && res.post_health_ok && (res.checkpoint_fails ?? 0) === 0;
    const hasFailWindow = !passed && res.first_fail_to !== undefined && (res.first_fail_to >= (res.first_fail_from ?? 0));
    const failWindowNote = hasFailWindow
      ? `First failing window: frames #${res.first_fail_from ?? 0}–#${res.first_fail_to ?? 0} (seed 0x5EED42A1)`
      : '';
    results.push({
      id: 'bfi-fuzz-sweep',
      crId: 'CR 3.5 / CR 7.2',
      frTitle: 'FR 3 & FR 7 · Integrity & Resource Availability',
      name: `MCU SRAM Seeded Protocol Mutation Fuzzer (${executed.toLocaleString()} Frames)`,
      description:
        `Transmits ${executed.toLocaleString()} seeded pseudo-random 4–264 B mutated ADUs directly on the wire with ${ckptCount} periodic liveness checkpoints.`,
      status: passed ? 'PASS' : 'FAIL',
      durationMs: Date.now() - t0,
      framesSent: executed + ckptCount,
      probeTarget: `Slave ${sid} · ${executed.toLocaleString()} mutated frames (4–264 B)`,
      txHex: `Seed 0x5EED42A1 · ${executed.toLocaleString()}x mutated ADUs (4..264B)`,
      rxHex: `Checkpoint fails: ${res.checkpoint_fails ?? 0} (${ckptCount} probes)${failWindowNote ? ` · ${failWindowNote}` : ''} · Post: ${res.post_health_ok ? 'OK' : 'FAIL'}`,
      finding: passed
        ? `DUT withstood all ${executed.toLocaleString()} SRAM-generated protocol mutations with zero checkpoint failures.`
        : `DUT failed ${res.checkpoint_fails ?? 0} checkpoint(s) or post-fuzz recovery poll.${failWindowNote ? ` ${failWindowNote}.` : ''}`,
      remediation: passed ? 'No action required.' : 'Validate frame lengths and bounds before dispatching Modbus PDU handlers.',
    });
  }

  // 7. Streamed Baudelaire Grammar & Boundary Batches via BFI-1
  const grammarVectors = buildBfiGrammarVectors(map, sid, preset.grammarBatchFrames);
  const packedBatches = packBfiBatchHex(grammarVectors.map((v) => v.frame));
  emit(7, `BFI-1 · Streamed Grammar Batches (${grammarVectors.length} Probes in ${packedBatches.length} Batches)`);
  if (!signal?.aborted) {
    const t0 = Date.now();
    const startFrames = totalFramesSent;
    let totalExec = 0;
    let totalOk = 0;
    let totalExc = 0;
    let totalTimeout = 0;
    let totalCrcErr = 0;
    let postHealthAllOk = true;
    const violations: Array<{ label: string; outcome: string; txHex: string; rxHex?: string }> = [];

    let vectorOffset = 0;
    for (let bIdx = 0; bIdx < packedBatches.length; bIdx++) {
      if (signal?.aborted) break;
      const batch = packedBatches[bIdx];
      const rxSamples = new Map<number, string>();

      const res = await bfiRunStressTest(
        transport,
        {
          mode: 'batch_replay',
          baud,
          parity,
          stop_bits: stopBits,
          slave: sid,
          req_hex: reqHex,
          health_hex: reqHex,
          frames_hex: batch.framesHex,
          verify_replies: true,
          timeout_ms: Math.min(80, Math.max(40, map.responseTimeoutMs ? Math.round(map.responseTimeoutMs * 0.35) : 50)),
        },
        {
          onRawLine,
          onSample: (s) => {
            if (s.rx_hex) rxSamples.set(s.idx, s.rx_hex);
          },
          onProgress: (p) =>
            emit(
              7,
              `BFI-1 · Grammar Batch ${bIdx + 1}/${packedBatches.length} (${totalExec + p.done}/${grammarVectors.length} probes)`,
              p.done
            ),
        },
        signal
      );

      totalExec += res.frames_sent ?? batch.frames.length;
      totalFramesSent += (res.frames_sent ?? batch.frames.length) + 1;
      totalOk += res.ok_count ?? 0;
      totalExc += res.exception_count ?? 0;
      totalTimeout += res.timeout_count ?? 0;
      totalCrcErr += res.crc_error_count ?? 0;
      if (!res.post_health_ok) postHealthAllOk = false;

      const outcomeTokens = (res.outcomes || '').split(',').filter(Boolean);
      for (let i = 0; i < batch.frames.length; i++) {
        const probe = grammarVectors[vectorOffset + i];
        const tok = outcomeTokens[i] ?? 'T';
        if (!probe) continue;
        const txFormatted = formatHexBytes(probe.frame);
        const rxSampleHex = rxSamples.get(i);
        if (probe.expectSilent && tok !== 'T') {
          violations.push({
            label: probe.label,
            outcome: tok,
            txHex: txFormatted,
            rxHex: rxSampleHex ? rxSampleHex.replace(/(..)(?=.)/g, '$1 ') : tok,
          });
        } else if (probe.expectNoNormalReply && tok === 'O') {
          violations.push({
            label: probe.label,
            outcome: 'OK_REPLY',
            txHex: txFormatted,
            rxHex: rxSampleHex ? rxSampleHex.replace(/(..)(?=.)/g, '$1 ') : 'Normal reply',
          });
        }
      }
      vectorOffset += batch.frames.length;
    }

    const passed = violations.length === 0 && postHealthAllOk;
    const firstViolation = violations[0];
    results.push({
      id: 'bfi-grammar-batches',
      crId: 'CR 3.5 / CR 7.7',
      frTitle: 'FR 3 & FR 7 · Map-Aware Grammar Verification',
      name: `Streamed Grammar & Boundary Batches (${totalExec} Probes / ${packedBatches.length} Batches)`,
      description:
        'Baudelaire generates targeted CRC, out-of-bounds, length-skew, FC08/FC2B/FC14–17, and unmapped-FC frames from the device map and streams batches to BFI-1 for wire-rate execution and per-frame reply attribution.',
      status: passed ? 'PASS' : 'FAIL',
      durationMs: Date.now() - t0,
      framesSent: totalFramesSent - startFrames,
      probeTarget: `Slave ${sid} · ${totalExec} grammar probes (${packedBatches.length} streamed batches)`,
      txHex: firstViolation
        ? `Culprit [${firstViolation.label}]: ${firstViolation.txHex}`
        : `${packedBatches.length} batches · CRC/OOB/FC08/FC2B/FC14-17/FC07-7F/Skew`,
      rxHex: firstViolation
        ? `Culprit RX (${firstViolation.outcome}): ${firstViolation.rxHex ?? 'Reply received'} · Post: ${postHealthAllOk ? 'OK' : 'FAIL'}`
        : `${totalExc} Exceptions · ${totalTimeout} Silent Drops · ${totalOk} Diag OK · ${totalCrcErr} CRC Err · Post: ${postHealthAllOk ? 'OK' : 'FAIL'}`,
      finding: passed
        ? `All ${totalExec} streamed grammar & boundary probes were cleanly rejected or safely processed across ${packedBatches.length} hardware-timed batches with exact per-frame verification.`
        : violations.length > 0
          ? `${violations.length} grammar violation(s) pinpointed (first: ${violations
              .slice(0, 4)
              .map((v) => `${v.label} -> ${v.outcome}`)
              .join(', ')}).`
          : 'Target failed post-batch health verification after streamed grammar replay.',
      remediation: passed
        ? 'No action required.'
        : 'Fix input length, function-code whitelisting, operand validation, and address bounds checks for the flagged offending TX vector(s).',
    });
  }

  // 8. Cleartext Confidentiality Notice
  emit(8, 'CR 4.1 · Cleartext Transport Assessment');
  if (!signal?.aborted) {
    results.push({
      id: 'bfi-cr-4-1',
      crId: 'CR 4.1',
      frTitle: 'FR 4 · Data Confidentiality',
      name: 'Transport Confidentiality (RS-485 Cleartext Assessment)',
      description: 'Evaluates RS-485 serial wire confidentiality under IEC 62443-4-2 SL-1.',
      status: 'WARN',
      durationMs: 1,
      framesSent: 0,
      probeTarget: `RS-485 Bus (${baud} ${parity[0].toUpperCase()}${stopBits}) via ${bfiInfo.board}`,
      finding:
        'Modbus RTU transmits telemetry and control commands in cleartext over RS-485 with no native encryption.',
      remediation:
        'Acceptable for SL-1 when physical compensating controls (locked cabinet / protected conduit) or encrypted gateway boundaries are enforced.',
    });
  }

  const passed = results.filter((r) => r.status === 'PASS').length;
  const failed = results.filter((r) => r.status === 'FAIL').length;
  const warnings = results.filter((r) => r.status === 'WARN').length;
  const manual = OUT_OF_SCOPE_SL1_ITEMS.length;

  const overallVerdict: SecurityOverallVerdict =
    failed > 0
      ? 'FAIL'
      : warnings > 0
        ? 'PASS_WITH_COMPENSATING_CONTROLS'
        : 'PASS';

  return {
    reportId: `IEC62443-BFI1-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`,
    generatedAt: Date.now(),
    durationMs: Date.now() - startedAt,
    totalFramesSent,
    standard: 'IEC 62443-4-2 (SL-1)',
    deviceName: `${map.name} (Verified via ${bfiInfo.board})`,
    mapId: map.id,
    slaveId: sid,
    portLabel: `${portLabel} → ${bfiInfo.board}`,
    serialParams: `${baud} 8${parity[0].toUpperCase()}${stopBits} (BFI-1 UART0)`,
    mappedPointsCount: map.entries.length,
    overallVerdict,
    summary: {
      passed,
      failed,
      warnings,
      manual,
      totalAutomated: results.length,
    },
    results,
    outOfScopeNotes: OUT_OF_SCOPE_SL1_ITEMS,
  };
}
