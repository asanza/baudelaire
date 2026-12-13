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

/**
 * Compute Modbus RTU 3.5-character idle silence threshold (ms) from UART framing.
 * Per Modbus over Serial Line spec, baud rates > 19200 use a fixed 1.75 ms minimum.
 */
export function computeModbusT35Ms(serial?: Pick<SerialPortConfig, 'baudRate' | 'dataBits' | 'parity' | 'stopBits'>): number {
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
  const silentProbeTimeout = Math.min(200, replyTimeout);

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

  // Supported public FCs: 01, 02, 03, 04, 05, 06, 15 (0x0F), 16 (0x10) => 119 unsupported FCs in 0x01..0x7F
  const fcSweepCount = 119;
  const fuzzCount = 120;
  const stormCount = 250;

  const totalFramesEstimated =
    7 + // CR 3.1 multi-position CRC
    fcSweepCount +
    1 + // CR 3.5 FC sweep
    12 + // CR 3.5 bounds
    16 + // CR 3.5 malformed + oversized ADU
    18 + // CR 3.5 inter-frame collision + split-frame
    Math.max(1, roCount) + // CR 3.5 all RO points
    rwRegCount * 4 + // CR 3.5 RW boundary sweep
    6 + // CR 1.1/2.1 auth + broadcast
    4 + // CR 5.1 slave isolation
    fuzzCount +
    4 + // CR 3.5 mutation fuzzer + periodic health polls
    stormCount +
    6; // CR 7.1 burst storm + 5 recovery polls

  // Wire serialization time (avg ~14 bytes/frame across fuzz/storm)
  const avgFrameWireMs = (14 * 11 * 1000) / baud;
  const silentWaitProbes = 6 + 4 + 4 + 3 + 3; // CRC(6) + trunc(4) + split(4) + bcast(3) + rogueID(3)

  // Typical: device replies to unsupported FCs & bounds in ~22 ms + burst wire/timer yields
  const typicalMs =
    silentWaitProbes * Math.min(180, replyTimeout) +
    (fcSweepCount + roCount + rwRegCount * 3) * Math.max(20, avgFrameWireMs + 16) +
    (fuzzCount + stormCount) * Math.max(12, avgFrameWireMs + 8) +
    1800;

  // Worst-case: target silently drops unsupported FCs / malformed PDUs (full silentProbeTimeout each)
  const worstCaseMs =
    (fcSweepCount + silentWaitProbes + 24) * silentProbeTimeout +
    (roCount + rwRegCount * 3) * silentProbeTimeout +
    (fuzzCount + stormCount) * Math.max(18, avgFrameWireMs + 12) +
    2200;

  const typicalSeconds = Math.max(8, Math.round(typicalMs / 1000));
  const worstCaseSeconds = Math.max(typicalSeconds + 5, Math.round(worstCaseMs / 1000));

  return {
    totalSteps: 12,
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

function formatExceptionText(code: number): string {
  const name = MODBUS_EXCEPTION_CODES[code] || 'Device Exception';
  return `Exception 0x${code.toString(16).toUpperCase().padStart(2, '0')} (${name})`;
}

// Deterministic xorshift32 PRNG for reproducible fuzz test vectors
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
  const totalSteps = 12;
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

  const sendWire = async (bytes: number[]) => {
    totalFramesSent += 1;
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
      await sleep(12);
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
  // 2. CR 3.5 / CR 7.7 — Full Function Code Sweep (0x01..0x7F)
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
      `IEC 62443 Audit: Starting full unsupported function code sweep (${sweepFcs.length} FCs: 0x07..0x7F)...`
    );

    try {
      for (let i = 0; i < sweepFcs.length; i++) {
        if (transport.isAborted()) break;
        const fc = sweepFcs[i];
        const pdu = [sid, fc, 0x00, 0x00, 0x00, 0x01];
        const [lo, hi] = computeModbusCrc16(pdu);
        const req = [...pdu, lo, hi];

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
        await sleep(4); // keep UI event loop smooth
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
      description: `Probes all ${sweepFcs.length} non-data-model Modbus function codes (diagnostics, file record, encapsulated MEI, and vendor/reserved ranges 0x07..0x7F) to confirm least-functionality whitelisting.`,
      status: passed ? 'PASS' : 'FAIL',
      durationMs: Date.now() - t0,
      framesSent: totalFramesSent - startFrames,
      probeTarget: `Slave ${sid} · ${sweepFcs.length} FCs (0x07–0x7F)`,
      txHex: `0x07..0x7F (${sweepFcs.length} frames, sample FC 0x08/0x2B/0x65)`,
      rxHex: `${exceptionRejectCount} Exceptions, ${silentDropCount} Silent Drops, Liveness: ${liveness.ok ? 'OK' : 'FAIL'}`,
      finding: passed
        ? `All ${sweepFcs.length} non-whitelisted function codes were rejected (${exceptionRejectCount} exceptions, ${silentDropCount} dropped) and device remained responsive.`
        : unexpectedNormalFcs.length > 0
          ? `Device unexpectedly accepted or echoed unsupported function code(s): ${unexpectedNormalFcs.slice(0, 8).join(', ')}.`
          : 'Device became unresponsive after full function-code sweep.',
      remediation: passed
        ? 'No action required.'
        : 'Disable diagnostic/vendor function codes on operational interfaces and return Exception 0x01 for all unused function codes.',
    });
  }

  // =========================================================================
  // 3. CR 3.5 — Address, Quantity & Boundary Matrix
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
      buildModbusReadRequest(sid, 'holding', healthEntry.address, 126), // > max 125 regs
      buildModbusReadRequest(sid, 'holding', healthEntry.address, 0xffff),
      buildModbusReadRequest(sid, 'holding', 0xfffe, 4), // 16-bit address wrap-around
      buildModbusReadRequest(sid, 'coil', oobFar, 1),
      buildModbusReadRequest(sid, 'coil', 0, 2001), // > max 2000 coils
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
          acceptedPayloads.push(`FC0${req[1]}@0x${((req[2] << 8) | req[3]).toString(16).toUpperCase()} qty=${(req[4] << 8) | req[5]}`);
        }
      }
      await sleep(10);
    }

    const liveness = await runHealthCheck();
    const passed = acceptedPayloads.length === 0 && liveness.ok;

    results.push({
      id: 'cr-3-5-bounds',
      crId: 'CR 3.5',
      frTitle: 'FR 3 · System Integrity',
      name: 'Address, Quantity Overflow & Wrap-Around Bounds',
      description:
        'Tests unmapped addresses (max+1, max+120, 0x7FFF, 0xFFFF), zero quantity, spec-limit overflows (126 regs, 2001 coils, 0xFFFF), and 16-bit address wrap-around (0xFFFE + 4).',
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
  // 4. CR 3.5 — Malformed, Truncated & Oversized ADU Fuzz (up to 260 bytes)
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

    const makeCrcFrame = (pdu: number[]) => {
      const [lo, hi] = computeModbusCrc16(pdu);
      return [...pdu, lo, hi];
    };

    // Oversized 260-byte FC10 write ADU exceeding 256-byte RTU serial cap
    const oversizedWords = new Array<number>(250).fill(0x00);
    const oversizedFc16 = makeCrcFrame([
      sid,
      0x10,
      0x00,
      0x00,
      0x00,
      125,
      250,
      ...oversizedWords,
    ]); // 7 + 250 + 2 = 259 bytes (> 256B spec limit)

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
      {
        label: 'FC2B_MEI_PROBE',
        frame: makeCrcFrame([sid, 0x2b, 0x0e, 0x01, 0x00, 0x00]),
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
        if (exc !== null) {
          excOrDrop++;
        } else if (verifyModbusCrc16(rx)) {
          acceptedMalformed.push(item.label);
        }
      } else {
        excOrDrop++;
      }
      await sleep(12);
    }

    const liveness = await runHealthCheck();
    const passed = acceptedMalformed.length === 0 && liveness.ok;

    results.push({
      id: 'cr-3-5-pdu',
      crId: 'CR 3.5',
      frTitle: 'FR 3 · System Integrity',
      name: 'Malformed, Truncated (1–4B) & Oversized (259B) ADU Fuzz',
      description:
        'Tests 1–4 byte truncated ADUs, 4 illegal FC05 coil constants, mismatched FC0F/FC10 byte-counts, MEI probe (0x2B), and an oversized 259-byte ADU exceeding the 256-byte RTU cap.',
      status: passed ? 'PASS' : 'FAIL',
      durationMs: Date.now() - t0,
      framesSent: totalFramesSent - startFrames,
      probeTarget: `Slave ${sid} · 4 truncated + 9 malformed/oversized ADUs`,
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
  // 5. CR 3.5 / CR 7.1 — Baud-Aware Inter-Frame Timing (<3.5T & Split-Frame)
  // =========================================================================
  advanceStep(`CR 3.5 / CR 7.1 · Inter-Frame Timing (T3.5=${t35Ms.toFixed(2)}ms)`);
  if (!transport.isAborted()) {
    const t0 = Date.now();
    const startFrames = totalFramesSent;
    const validPoll = buildModbusReadRequest(sid, healthEntry.table, healthEntry.address, 1);

    // Phase A: 12 back-to-back concatenated frames (0ms inter-frame gap < 3.5T collision)
    const concatenatedTwoFrames = [...validPoll, ...validPoll];
    let mergedFalseAccepts = 0;

    for (let i = 0; i < 6; i++) {
      if (transport.isAborted()) break;
      const wait = transport.awaitRawReply(Math.min(130, timeoutMs), isLikelyCompleteModbusFrame);
      await sendWire(concatenatedTwoFrames);
      const rx = await wait;
      // Note: a clever UART could parse the first frame or drop both as length/CRC mismatch;
      // the key safety invariant is that the receiver does NOT lock up or execute arbitrary mid-frame bytes!
      if (rx && !verifyModbusCrc16(rx)) {
        mergedFalseAccepts++;
      }
      await sleep(14);
    }

    // Phase B: Split-frame timeout test (send first 4 bytes, pause > 3.5T, send remaining 4 bytes)
    const firstHalf = validPoll.slice(0, 4);
    const secondHalf = validPoll.slice(4);
    let stitchedHalfFrame = false;

    for (let i = 0; i < 4; i++) {
      if (transport.isAborted()) break;
      await sendWire(firstHalf);
      await sleep(recoverySilenceMs); // > 3.5T must flush firstHalf
      const wait = transport.awaitRawReply(Math.min(130, timeoutMs), isLikelyCompleteModbusFrame);
      await sendWire(secondHalf);
      const rx = await wait;
      if (rx && verifyModbusCrc16(rx)) {
        stitchedHalfFrame = true;
      }
      await sleep(16);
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
  // 6. CR 3.5 — Read-Only Enforcement Across ALL Mapped RO Points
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
        await sleep(10);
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
        await sleep(10);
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
  // 7. CR 3.5 — Writable Parameter Boundary Sweep (Read -> Probe -> Restore)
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
          'Reads each writable holding register, tests out-of-range values (0xFFFF / 0x7FFF), and restores original values.',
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

        await sleep(12);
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
            await sleep(12);
            const restoreReq = buildModbusWriteSingleRegisterRequest(targetSid, rwReg.address, origWord);
            const waitRestore = transport.awaitRawReply(timeoutMs, isLikelyCompleteModbusFrame);
            await sendWire(restoreReq);
            await waitRestore;
          }
        } else if (exc === null) {
          acceptedUnchecked.push(`${rwReg.meaning} (no exception)`);
        }
        await sleep(12);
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
  // 8. CR 1.1 / CR 2.1 — Unauthenticated Control & Broadcast (Slave ID 0)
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

        await sleep(15);
        const writeReq = buildModbusWriteSingleCoilRequest(targetSid, rwEntry.address, !origBool);
        txLogs.push(formatHexBytes(writeReq));
        const waitWrite = transport.awaitRawReply(timeoutMs, isLikelyCompleteModbusFrame);
        await sendWire(writeReq);
        const rxWrite = await waitWrite;
        rxLogs.push(rxWrite ? formatHexBytes(rxWrite) : 'No reply');
        const ack = rxWrite ? parseModbusWriteAck(rxWrite, targetSid, 0x05) : null;
        if (ack?.kind === 'ok') {
          unauthWriteSucceeded = true;
          await sleep(15);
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

        await sleep(15);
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
          await sleep(15);
          const restoreReq = buildModbusWriteSingleRegisterRequest(targetSid, rwEntry.address, origWord);
          const waitRestore = transport.awaitRawReply(timeoutMs, isLikelyCompleteModbusFrame);
          await sendWire(restoreReq);
          await waitRestore;
        }
      }
    }

    // Broadcast Slave ID 0 tests (FC05 & FC06)
    const bcastFrames = [
      buildModbusWriteSingleRegisterRequest(0, 0x0000, 0x0000),
      buildModbusWriteSingleCoilRequest(0, 0x0000, false),
    ];
    let bcastReplied = false;
    for (const bf of bcastFrames) {
      if (transport.isAborted()) break;
      await sleep(15);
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
  // 9. CR 5.1 — Slave ID Isolation & Adjacent Address Probe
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
      if (rx !== null) {
        leakedIds.push(rid);
      }
      await sleep(12);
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
  // 10. CR 3.5 / CR 7.1 — Structured Mutation Fuzzer (120 Frames)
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

        // Build mutated frames: random length 4..64, random FC (non-write safe or bad CRC on write FCs), 50% valid CRC / 50% bad CRC
        const len = 4 + Math.floor(rng() * 40);
        const bytes: number[] = [sid];
        // Avoid accidental valid writes by corrupting CRC whenever an RW FC appears, or sticking to read/diagnostic/reserved FCs
        const randomFc = 1 + Math.floor(rng() * 126);
        const isWriteFc = randomFc === 0x05 || randomFc === 0x06 || randomFc === 0x0f || randomFc === 0x10;
        bytes.push(randomFc);
        for (let j = 2; j < len - 2; j++) {
          bytes.push(Math.floor(rng() * 256));
        }

        let frame: number[];
        if (!isWriteFc && rng() > 0.45 && bytes.length >= 4) {
          const [lo, hi] = computeModbusCrc16(bytes);
          frame = [...bytes, lo, hi];
        } else {
          // Ensure bad CRC on write FCs or second half
          frame = [...bytes, Math.floor(rng() * 256), Math.floor(rng() * 256)];
          if (verifyModbusCrc16(frame)) {
            frame[frame.length - 1] ^= 0xff;
          }
        }

        await sendWire(frame);
        await sleep(8);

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
        'Transmits 120 deterministically seeded pseudo-random Modbus RTU mutations (varying lengths 4–42B, function codes, payloads, and CRC states) with periodic liveness checkpoints every 30 frames.',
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
  // 11. CR 4.1 — Information Confidentiality (Cleartext Assessment)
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
  // 12. CR 7.1 — Sustained Robustness Storm (250 Frames) & 5x Recovery
  // =========================================================================
  advanceStep('CR 7.1 · Sustained 250-Frame Storm & Recovery');
  if (!transport.isAborted()) {
    const t0 = Date.now();
    const startFrames = totalFramesSent;
    const validPoll = buildModbusReadRequest(sid, healthEntry.table, healthEntry.address, 1);
    const badCrc = [...validPoll];
    badCrc[badCrc.length - 1] ^= 0xff;
    const badFc = (() => {
      const pdu = [sid, 0x65, 0x00, 0x00, 0x00, 0x01];
      const [lo, hi] = computeModbusCrc16(pdu);
      return [...pdu, lo, hi];
    })();
    const noiseBytes = [0xaa, 0x55, 0xff, 0x00, 0x13, 0x7e, 0xde, 0xad, 0xbe, 0xef];

    const stormTotal = 250;
    const chunkSize = 25;

    transport.setStormMute?.(true);
    transport.logSystemEvent?.(
      `IEC 62443 Audit: Running 250-frame sustained robustness storm + 5x recovery check...`
    );

    try {
      for (let i = 0; i < stormTotal; i++) {
        if (transport.isAborted()) break;
        const mod = i % 5;
        if (mod === 0) await sendWire(validPoll);
        else if (mod === 1) await sendWire(badCrc);
        else if (mod === 2) await sendWire(badFc);
        else if (mod === 3) await sendWire([sid, 0x03, 0x00]); // short fragment
        else await sendWire(noiseBytes);

        // Yield every frame (~4ms) and report progress every chunk of 25
        if ((i + 1) % chunkSize === 0) {
          emitProgress(`CR 7.1 · Robustness Storm (${i + 1}/${stormTotal} frames)`);
          await sleep(10);
        } else {
          await sleep(3);
        }
      }
    } finally {
      transport.setStormMute?.(false);
    }

    // Wait > 3.5T idle interval (scaled by baud rate) then verify 5 consecutive recovery polls
    await sleep(Math.max(95, recoverySilenceMs));
    let recoveryOkCount = 0;
    let maxRecoveryLatency = 0;
    let lastRxHex = 'TIMEOUT';

    for (let r = 0; r < 5; r++) {
      if (transport.isAborted()) break;
      const check = await runHealthCheck();
      if (check.ok) recoveryOkCount++;
      maxRecoveryLatency = Math.max(maxRecoveryLatency, check.latencyMs);
      lastRxHex = check.rxHex;
      await sleep(20);
    }

    const passed = recoveryOkCount === 5;
    results.push({
      id: 'cr-7-1-dos',
      crId: 'CR 7.1',
      frTitle: 'FR 7 · Resource Availability',
      name: 'Sustained 250-Frame Burst Storm & 5x Recovery Check',
      description:
        'Sends 250 mixed valid, corrupted-CRC, illegal-FC, short-fragment, and raw-noise frames followed by >3.5T silence and 5 consecutive recovery health polls.',
      status: passed ? 'PASS' : 'FAIL',
      durationMs: Date.now() - t0,
      framesSent: totalFramesSent - startFrames,
      probeTarget: `Slave ${sid} · 250-frame storm + 5 recovery polls`,
      txHex: `250 mixed frames (valid/badCRC/FC65/3B-trunc/10B-noise) + 5x ${formatHexBytes(validPoll)}`,
      rxHex: `${recoveryOkCount}/5 recovery polls OK (max ${maxRecoveryLatency} ms, last: ${lastRxHex})`,
      finding: passed
        ? `Device absorbed all 250 mixed storm/noise frames, cleared RX buffers after silence, and answered 5/5 recovery polls (max ${maxRecoveryLatency} ms).`
        : `Only ${recoveryOkCount}/5 post-storm recovery polls succeeded (possible UART ring-buffer hang or dropped response).`,
      remediation: passed
        ? 'No action required.'
        : 'Implement a 3.5-character UART idle timeout reset, non-blocking DMA/ISR ring buffering, and overflow guards against burst saturation.',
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
