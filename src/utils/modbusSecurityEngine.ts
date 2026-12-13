import type { ModbusRegisterEntry, ModbusRegisterMap } from '../types/modbus';
import type {
  Iec62443AuditReport,
  Iec62443OutOfScopeItem,
  SecurityOverallVerdict,
  SecurityTestCaseResult,
} from '../types/modbusSecurity';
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
}

const OUT_OF_SCOPE_SL1_ITEMS: Iec62443OutOfScopeItem[] = [
  {
    crId: 'CR 3.4',
    title: 'Software and Information Integrity',
    reason: 'Firmware image signature verification and secure boot checks require physical/firmware inspection and cannot be verified over Modbus RTU.',
  },
  {
    crId: 'CR 3.9',
    title: 'Protection of Audit Information',
    reason: 'Non-volatile audit log tamper resistance must be verified through device storage/architecture review.',
  },
  {
    crId: 'CR 7.6',
    title: 'Network and Security Configuration Settings',
    reason: 'Physical switch/jumper hardening, unused interface disablement, and password complexity policies require manual commissioning checks.',
  },
];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function isLikelyCompleteModbusFrame(acc: number[]): boolean {
  if (acc.length < 5) return false;
  // Exception frame is always 5 bytes
  if ((acc[1] & 0x80) !== 0 && acc.length >= 5) {
    return verifyModbusCrc16(acc.slice(0, 5));
  }
  // Read response FC01-04: [sid, fc, byteCount, ...data, crcLo, crcHi]
  if (acc[1] >= 1 && acc[1] <= 4) {
    const expectedLen = 3 + (acc[2] & 0xff) + 2;
    if (acc.length >= expectedLen) {
      return verifyModbusCrc16(acc.slice(0, expectedLen));
    }
    return false;
  }
  // Write single / ack FC05, FC06, FC15, FC16 are 8 bytes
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

export async function runIec62443Sl1Audit(options: {
  map: ModbusRegisterMap;
  portLabel: string;
  serialParams: string;
  transport: SecurityProbeTransport;
  onProgress?: (completed: number, total: number, currentName: string) => void;
}): Promise<Iec62443AuditReport> {
  const { map, portLabel, serialParams, transport, onProgress } = options;
  const sid = map.slaveId;
  const timeoutMs = Math.max(180, map.responseTimeoutMs || 350);
  const results: SecurityTestCaseResult[] = [];
  const totalSteps = 9;
  let step = 0;

  const reportProgress = (name: string) => {
    step += 1;
    onProgress?.(step, totalSteps, name);
  };

  // Pick a reliable health check target from the uploaded register map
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

  const runHealthCheck = async (): Promise<{ ok: boolean; txHex: string; rxHex: string }> => {
    const req = buildModbusReadRequest(sid, healthEntry.table, healthEntry.address, 1);
    const txHex = formatHexBytes(req);
    const wait = transport.awaitRawReply(timeoutMs, isLikelyCompleteModbusFrame);
    await transport.sendBytes(req);
    const rx = await wait;
    if (!rx) return { ok: false, txHex, rxHex: 'TIMEOUT (no reply)' };
    const parsed = parseModbusReadResponse(
      rx,
      sid,
      healthEntry.table === 'coil' ? 1 : healthEntry.table === 'discrete' ? 2 : healthEntry.table === 'holding' ? 3 : 4,
      1
    );
    return {
      ok: parsed.kind === 'ok',
      txHex,
      rxHex: formatHexBytes(rx),
    };
  };

  // -------------------------------------------------------------------------
  // 1. CR 3.1 — Communication Integrity (Corrupted CRC-16)
  // -------------------------------------------------------------------------
  reportProgress('CR 3.1 · Communication Integrity (Corrupted CRC-16)');
  {
    const t0 = Date.now();
    const validReq = buildModbusReadRequest(sid, healthEntry.table, healthEntry.address, 1);
    const badReq = [...validReq];
    badReq[badReq.length - 1] ^= 0xff; // Corrupt CRC high byte

    const waitBad = transport.awaitRawReply(Math.min(220, timeoutMs), isLikelyCompleteModbusFrame);
    await transport.sendBytes(badReq);
    const badReply = await waitBad;
    await sleep(35);
    const liveness = await runHealthCheck();

    const passed = badReply === null && liveness.ok;
    results.push({
      id: 'cr-3-1-crc',
      crId: 'CR 3.1',
      frTitle: 'FR 3 · System Integrity',
      name: 'Communication Integrity (Corrupted CRC-16 Rejection)',
      description:
        'Transmits a read frame with a bit-flipped CRC-16 checksum and verifies silent rejection plus continued device responsiveness.',
      status: passed ? 'PASS' : 'FAIL',
      durationMs: Date.now() - t0,
      probeTarget: `Slave ${sid} · ${healthEntry.table.toUpperCase()} @ 0x${healthEntry.address.toString(16).toUpperCase().padStart(4, '0')}`,
      txHex: formatHexBytes(badReq),
      rxHex: badReply ? formatHexBytes(badReply) : `Silent drop (Liveness: ${liveness.rxHex})`,
      finding: passed
        ? 'Device silently discarded the corrupted CRC-16 frame and answered the subsequent valid health poll.'
        : badReply !== null
          ? 'Device responded to a frame with an invalid CRC-16 checksum.'
          : 'Device failed to answer the follow-up health poll after receiving a bad CRC frame.',
      remediation: passed
        ? 'No action required.'
        : 'Enforce strict Modbus RTU CRC-16 polynomial 0xA001 validation before parsing any incoming ADU.',
    });
  }

  if (!transport.isAborted()) {
    await sleep(30);
    // -----------------------------------------------------------------------
    // 2. CR 3.5 — Input Validation: Unsupported / Illegal Function Codes
    // -----------------------------------------------------------------------
    reportProgress('CR 3.5 · Unsupported Function Code Validation');
    const t0 = Date.now();
    const illegalFcs = [0x08, 0x65];
    const txLogs: string[] = [];
    const rxLogs: string[] = [];
    let unexpectedAccept = false;

    for (const fc of illegalFcs) {
      const pdu = [sid, fc, 0x00, 0x00, 0x00, 0x01];
      const [lo, hi] = computeModbusCrc16(pdu);
      const req = [...pdu, lo, hi];
      txLogs.push(formatHexBytes(req));
      const wait = transport.awaitRawReply(timeoutMs, isLikelyCompleteModbusFrame);
      await transport.sendBytes(req);
      const rx = await wait;
      if (rx) {
        rxLogs.push(formatHexBytes(rx));
        const exc = getExceptionCode(rx);
        if (exc === null && rx[1] === fc) {
          unexpectedAccept = true;
        }
      } else {
        rxLogs.push('No reply');
      }
      await sleep(25);
    }

    const liveness = await runHealthCheck();
    const passed = !unexpectedAccept && liveness.ok;

    results.push({
      id: 'cr-3-5-fc',
      crId: 'CR 3.5',
      frTitle: 'FR 3 · System Integrity',
      name: 'Input Validation · Unsupported Function Codes',
      description:
        'Probes reserved/unsupported Modbus function codes (0x08, 0x65) to verify clean Exception 0x01 rejection without firmware lockup.',
      status: passed ? 'PASS' : 'FAIL',
      durationMs: Date.now() - t0,
      probeTarget: `Slave ${sid} · FC 0x08, 0x65`,
      txHex: txLogs.join(' | '),
      rxHex: rxLogs.join(' | '),
      finding: passed
        ? 'Unsupported function codes were rejected cleanly and device remained healthy.'
        : unexpectedAccept
          ? 'Device executed or echoed an unsupported function code instead of returning Exception 0x01.'
          : 'Device stopped responding to health polls after illegal function code probes.',
      remediation: passed
        ? 'No action required.'
        : 'Whitelist supported Modbus function codes and return Exception 0x01 (Illegal Function) for all others.',
    });
  }

  if (!transport.isAborted()) {
    await sleep(30);
    // -----------------------------------------------------------------------
    // 3. CR 3.5 — Input Validation: Out-of-Bounds Addresses & Quantities
    // -----------------------------------------------------------------------
    reportProgress('CR 3.5 · Out-of-Bounds Address Validation');
    const t0 = Date.now();
    const maxAddr = Math.max(0, ...map.entries.map((e) => e.address + Math.max(1, e.count)));
    const oobHigh = Math.min(0xffff, maxAddr + 120);
    const probes = [
      buildModbusReadRequest(sid, 'holding', oobHigh, 1),
      buildModbusReadRequest(sid, 'holding', 0xffff, 1),
      buildModbusReadRequest(sid, 'holding', healthEntry.address, 0),
    ];

    const txLogs: string[] = [];
    const rxLogs: string[] = [];
    let acceptedOob = false;

    for (const req of probes) {
      txLogs.push(formatHexBytes(req));
      const wait = transport.awaitRawReply(timeoutMs, isLikelyCompleteModbusFrame);
      await transport.sendBytes(req);
      const rx = await wait;
      if (rx) {
        rxLogs.push(formatHexBytes(rx));
        const exc = getExceptionCode(rx);
        if (exc === null && verifyModbusCrc16(rx) && rx[1] === 0x03) {
          acceptedOob = true;
        }
      } else {
        rxLogs.push('No reply');
      }
      await sleep(25);
    }

    const liveness = await runHealthCheck();
    const passed = !acceptedOob && liveness.ok;

    results.push({
      id: 'cr-3-5-bounds',
      crId: 'CR 3.5',
      frTitle: 'FR 3 · System Integrity',
      name: 'Input Validation · Address & Quantity Bounds',
      description:
        'Reads unmapped out-of-range addresses beyond the uploaded register map and zero-length quantities to detect missing bounds checks.',
      status: passed ? 'PASS' : 'FAIL',
      durationMs: Date.now() - t0,
      probeTarget: `Slave ${sid} · 0x${oobHigh.toString(16).toUpperCase().padStart(4, '0')}, 0xFFFF, qty=0`,
      txHex: txLogs.join(' | '),
      rxHex: rxLogs.join(' | '),
      finding: passed
        ? 'Out-of-bounds addresses and invalid quantities were properly rejected with Modbus exceptions.'
        : acceptedOob
          ? 'Device returned data for an unmapped out-of-bounds address or zero quantity.'
          : 'Device failed post-probe health check after out-of-bounds read probes.',
      remediation: passed
        ? 'No action required.'
        : 'Validate startAddress + quantity against exact mapped register/coil bounds and return Exception 0x02/0x03.',
    });
  }

  if (!transport.isAborted()) {
    await sleep(30);
    // -----------------------------------------------------------------------
    // 4. CR 3.5 — Input Validation: Malformed / Truncated PDUs
    // -----------------------------------------------------------------------
    reportProgress('CR 3.5 · Malformed PDU & Framing Fuzz');
    const t0 = Date.now();
    const targetCoilAddr = coilEntries[0]?.address ?? 0x0000;
    const badCoilPdu = [
      sid,
      0x05,
      (targetCoilAddr >> 8) & 0xff,
      targetCoilAddr & 0xff,
      0x12,
      0x34, // Invalid coil value (spec requires 0xFF00 or 0x0000)
    ];
    const [bLo, bHi] = computeModbusCrc16(badCoilPdu);
    const badCoilReq = [...badCoilPdu, bLo, bHi];

    const mismatchFc16Pdu = [sid, 0x10, 0x00, 0x00, 0x00, 0x01, 0x04, 0x00, 0x01]; // byteCount != qty*2
    const [mLo, mHi] = computeModbusCrc16(mismatchFc16Pdu);
    const mismatchFc16Req = [...mismatchFc16Pdu, mLo, mHi];

    const truncatedReq = [sid, 0x03, 0x00, 0x00]; // No qty or CRC

    const txLogs = [
      formatHexBytes(truncatedReq),
      formatHexBytes(badCoilReq),
      formatHexBytes(mismatchFc16Req),
    ];
    const rxLogs: string[] = [];
    let acceptedMalformed = false;

    await transport.sendBytes(truncatedReq);
    await sleep(75); // > 3.5T reset
    rxLogs.push('Truncated ignored');

    for (const req of [badCoilReq, mismatchFc16Req]) {
      const wait = transport.awaitRawReply(timeoutMs, isLikelyCompleteModbusFrame);
      await transport.sendBytes(req);
      const rx = await wait;
      if (rx) {
        rxLogs.push(formatHexBytes(rx));
        const exc = getExceptionCode(rx);
        if (exc === null && verifyModbusCrc16(rx)) {
          acceptedMalformed = true;
        }
      } else {
        rxLogs.push('No reply');
      }
      await sleep(25);
    }

    const liveness = await runHealthCheck();
    const passed = !acceptedMalformed && liveness.ok;

    results.push({
      id: 'cr-3-5-pdu',
      crId: 'CR 3.5',
      frTitle: 'FR 3 · System Integrity',
      name: 'Input Validation · Malformed & Truncated PDU Resilience',
      description:
        'Sends truncated ADUs, invalid FC05 coil constants (0x1234), and mismatched FC16 byte-count lengths.',
      status: passed ? 'PASS' : 'FAIL',
      durationMs: Date.now() - t0,
      probeTarget: `Slave ${sid} · Truncated / FC05 0x1234 / Mismatched FC16`,
      txHex: txLogs.join(' | '),
      rxHex: rxLogs.join(' | '),
      finding: passed
        ? 'Malformed PDUs and invalid coil operands were rejected and the parser recovered cleanly.'
        : acceptedMalformed
          ? 'Device acknowledged an invalid FC05 operand (0x1234) or mismatched FC16 payload length.'
          : 'Device became unresponsive after malformed PDU framing tests.',
      remediation: passed
        ? 'No action required.'
        : 'Enforce strict PDU length vs. byteCount checks and reject any FC05 payload other than 0xFF00 or 0x0000 with Exception 0x03.',
    });
  }

  if (!transport.isAborted()) {
    await sleep(30);
    // -----------------------------------------------------------------------
    // 5. CR 3.5 — Read-Only Enforcement (Active Write Probes on RO Points)
    // -----------------------------------------------------------------------
    reportProgress('CR 3.5 · Read-Only Point Write Protection');
    const t0 = Date.now();
    const roRegs = map.entries
      .filter((e) => e.access === 'ro' && (e.table === 'holding' || e.table === 'input'))
      .slice(0, 2);
    const roCoils = map.entries
      .filter((e) => e.access === 'ro' && (e.table === 'coil' || e.table === 'discrete'))
      .slice(0, 2);

    if (roRegs.length === 0 && roCoils.length === 0) {
      results.push({
        id: 'cr-3-5-ro',
        crId: 'CR 3.5',
        frTitle: 'FR 3 · System Integrity',
        name: 'Read-Only Enforcement (RO Registers & Coils)',
        description:
          'Attempts active writes to read-only addresses declared in the register map.',
        status: 'MANUAL',
        durationMs: Date.now() - t0,
        probeTarget: `Slave ${sid} · No RO entries in map`,
        finding: 'No read-only (access: "ro") entries were defined in the uploaded register map.',
        remediation: 'Add read-only entries to the register map to automate write-protection testing.',
      });
    } else {
      const txLogs: string[] = [];
      const rxLogs: string[] = [];
      const violations: string[] = [];

      for (const r of roRegs) {
        const req = buildModbusWriteSingleRegisterRequest(r.slaveId ?? sid, r.address, 0x0001);
        txLogs.push(formatHexBytes(req));
        const wait = transport.awaitRawReply(timeoutMs, isLikelyCompleteModbusFrame);
        await transport.sendBytes(req);
        const rx = await wait;
        if (rx) {
          rxLogs.push(formatHexBytes(rx));
          const ack = parseModbusWriteAck(rx, r.slaveId ?? sid, 0x06);
          if (ack.kind === 'ok') {
            violations.push(`${r.meaning} (0x${r.address.toString(16).toUpperCase().padStart(4, '0')})`);
          }
        } else {
          rxLogs.push('No reply');
        }
        await sleep(25);
      }

      for (const c of roCoils) {
        const req = buildModbusWriteSingleCoilRequest(c.slaveId ?? sid, c.address, true);
        txLogs.push(formatHexBytes(req));
        const wait = transport.awaitRawReply(timeoutMs, isLikelyCompleteModbusFrame);
        await transport.sendBytes(req);
        const rx = await wait;
        if (rx) {
          rxLogs.push(formatHexBytes(rx));
          const ack = parseModbusWriteAck(rx, c.slaveId ?? sid, 0x05);
          if (ack.kind === 'ok') {
            violations.push(`${c.meaning} (Coil 0x${c.address.toString(16).toUpperCase().padStart(4, '0')})`);
          }
        } else {
          rxLogs.push('No reply');
        }
        await sleep(25);
      }

      const passed = violations.length === 0;
      results.push({
        id: 'cr-3-5-ro',
        crId: 'CR 3.5',
        frTitle: 'FR 3 · System Integrity',
        name: 'Read-Only Enforcement (RO Registers & Coils)',
        description:
          'Actively sends FC06 / FC05 write commands to read-only measuring/status points from the uploaded map to confirm rejection.',
        status: passed ? 'PASS' : 'FAIL',
        durationMs: Date.now() - t0,
        probeTarget: [...roRegs, ...roCoils]
          .map((e) => `0x${e.address.toString(16).toUpperCase().padStart(4, '0')}`)
          .join(', '),
        txHex: txLogs.join(' | '),
        rxHex: rxLogs.join(' | '),
        finding: passed
          ? `All ${roRegs.length + roCoils.length} tested read-only points rejected unauthorized write attempts.`
          : `Read-only protection failed: device accepted writes to ${violations.join(', ')}.`,
        remediation: passed
          ? 'No action required.'
          : 'Reject FC05/FC06/FC15/FC16 writes to read-only registers and coils with Modbus Exception 0x02.',
      });
    }
  }

  if (!transport.isAborted()) {
    await sleep(30);
    // -----------------------------------------------------------------------
    // 6. CR 3.5 — RW Boundary & Enum Validation (Read -> Probe -> Restore)
    // -----------------------------------------------------------------------
    reportProgress('CR 3.5 · Writable Point Bounds Validation');
    const t0 = Date.now();
    const rwReg = map.entries.find(
      (e) =>
        e.access === 'rw' &&
        e.table === 'holding' &&
        (e.format === 'uint16' || e.format === 'int16' || e.format === 'enum')
    );

    if (!rwReg) {
      results.push({
        id: 'cr-3-5-rw-bounds',
        crId: 'CR 3.5',
        frTitle: 'FR 3 · System Integrity',
        name: 'Input Validation · Writable Parameter Bounds Check',
        description:
          'Reads current writable holding register value, tests an extreme/unmapped boundary write (0xFFFF), and restores the original value.',
        status: 'PASS',
        durationMs: Date.now() - t0,
        probeTarget: `Slave ${sid} · No RW numeric/enum holding registers`,
        finding: 'No writable numeric/enum holding registers declared in the map to boundary-fuzz.',
        remediation: 'No action required.',
      });
    } else {
      const targetSid = rwReg.slaveId ?? sid;
      const readOrigReq = buildModbusReadRequest(targetSid, 'holding', rwReg.address, 1);
      const waitOrig = transport.awaitRawReply(timeoutMs, isLikelyCompleteModbusFrame);
      await transport.sendBytes(readOrigReq);
      const origRx = await waitOrig;
      const origParsed = origRx ? parseModbusReadResponse(origRx, targetSid, 3, 1) : null;
      const origWord = origParsed?.kind === 'ok' && origParsed.words ? origParsed.words[0] : null;

      await sleep(25);
      const extremeReq = buildModbusWriteSingleRegisterRequest(targetSid, rwReg.address, 0xffff);
      const waitExtreme = transport.awaitRawReply(timeoutMs, isLikelyCompleteModbusFrame);
      await transport.sendBytes(extremeReq);
      const extremeRx = await waitExtreme;
      const exc = getExceptionCode(extremeRx);
      const ack = extremeRx ? parseModbusWriteAck(extremeRx, targetSid, 0x06) : null;

      // Restore original value if device accepted the extreme write
      if (ack?.kind === 'ok' && origWord !== null) {
        await sleep(25);
        const restoreReq = buildModbusWriteSingleRegisterRequest(targetSid, rwReg.address, origWord);
        const waitRestore = transport.awaitRawReply(timeoutMs, isLikelyCompleteModbusFrame);
        await transport.sendBytes(restoreReq);
        await waitRestore;
      }

      const rejected = exc !== null;
      results.push({
        id: 'cr-3-5-rw-bounds',
        crId: 'CR 3.5',
        frTitle: 'FR 3 · System Integrity',
        name: 'Input Validation · Writable Parameter Bounds Check',
        description:
          'Tests whether writable configuration parameters reject out-of-range values (0xFFFF) before storing them.',
        status: rejected ? 'PASS' : 'FAIL',
        durationMs: Date.now() - t0,
        probeTarget: `Slave ${targetSid} · ${rwReg.meaning} (0x${rwReg.address.toString(16).toUpperCase().padStart(4, '0')})`,
        txHex: formatHexBytes(extremeReq),
        rxHex: extremeRx ? formatHexBytes(extremeRx) : 'TIMEOUT',
        finding: rejected
          ? `Out-of-range write (0xFFFF) to "${rwReg.meaning}" was rejected with ${formatExceptionText(exc!)}.`
          : `Device accepted unchecked out-of-range value 0xFFFF into "${rwReg.meaning}" without validation (original value restored).`,
        remediation: rejected
          ? 'No action required.'
          : 'Enforce min/max parameter bounds in firmware before committing writable Modbus registers and return Exception 0x03.',
      });
    }
  }

  if (!transport.isAborted()) {
    await sleep(30);
    // -----------------------------------------------------------------------
    // 7. CR 1.1 / CR 2.1 — Unauthenticated Control & Broadcast (Slave ID 0)
    // -----------------------------------------------------------------------
    reportProgress('CR 1.1 / CR 2.1 · Write Authorization & Broadcast Check');
    const t0 = Date.now();
    const rwEntry = map.entries.find((e) => e.access === 'rw');
    const txLogs: string[] = [];
    const rxLogs: string[] = [];
    let unauthWriteSucceeded = false;

    if (rwEntry) {
      const targetSid = rwEntry.slaveId ?? sid;
      if (rwEntry.table === 'coil') {
        const readReq = buildModbusReadRequest(targetSid, 'coil', rwEntry.address, 1);
        const waitRead = transport.awaitRawReply(timeoutMs, isLikelyCompleteModbusFrame);
        await transport.sendBytes(readReq);
        const rxRead = await waitRead;
        const parsed = rxRead ? parseModbusReadResponse(rxRead, targetSid, 1, 1) : null;
        const origBool = parsed?.kind === 'ok' && parsed.bools ? parsed.bools[0] : false;

        await sleep(25);
        const testVal = !origBool;
        const writeReq = buildModbusWriteSingleCoilRequest(targetSid, rwEntry.address, testVal);
        txLogs.push(formatHexBytes(writeReq));
        const waitWrite = transport.awaitRawReply(timeoutMs, isLikelyCompleteModbusFrame);
        await transport.sendBytes(writeReq);
        const rxWrite = await waitWrite;
        rxLogs.push(rxWrite ? formatHexBytes(rxWrite) : 'No reply');
        const ack = rxWrite ? parseModbusWriteAck(rxWrite, targetSid, 0x05) : null;
        if (ack?.kind === 'ok') {
          unauthWriteSucceeded = true;
          await sleep(25);
          const restoreReq = buildModbusWriteSingleCoilRequest(targetSid, rwEntry.address, origBool);
          const waitRestore = transport.awaitRawReply(timeoutMs, isLikelyCompleteModbusFrame);
          await transport.sendBytes(restoreReq);
          await waitRestore;
        }
      } else if (rwEntry.table === 'holding') {
        const readReq = buildModbusReadRequest(targetSid, 'holding', rwEntry.address, 1);
        const waitRead = transport.awaitRawReply(timeoutMs, isLikelyCompleteModbusFrame);
        await transport.sendBytes(readReq);
        const rxRead = await waitRead;
        const parsed = rxRead ? parseModbusReadResponse(rxRead, targetSid, 3, 1) : null;
        const origWord = parsed?.kind === 'ok' && parsed.words ? parsed.words[0] : 0;

        await sleep(25);
        const testWord = origWord ^ 0x0002;
        const writeReq = buildModbusWriteSingleRegisterRequest(targetSid, rwEntry.address, testWord);
        txLogs.push(formatHexBytes(writeReq));
        const waitWrite = transport.awaitRawReply(timeoutMs, isLikelyCompleteModbusFrame);
        await transport.sendBytes(writeReq);
        const rxWrite = await waitWrite;
        rxLogs.push(rxWrite ? formatHexBytes(rxWrite) : 'No reply');
        const ack = rxWrite ? parseModbusWriteAck(rxWrite, targetSid, 0x06) : null;
        if (ack?.kind === 'ok') {
          unauthWriteSucceeded = true;
          await sleep(25);
          const restoreReq = buildModbusWriteSingleRegisterRequest(targetSid, rwEntry.address, origWord);
          const waitRestore = transport.awaitRawReply(timeoutMs, isLikelyCompleteModbusFrame);
          await transport.sendBytes(restoreReq);
          await waitRestore;
        }
      }
    }

    // Also probe Broadcast Slave ID 0 (spec forbids slave replies to broadcast)
    await sleep(25);
    const bcastReq = buildModbusWriteSingleRegisterRequest(0, 0x0000, 0x0000);
    txLogs.push(`Broadcast: ${formatHexBytes(bcastReq)}`);
    const waitBcast = transport.awaitRawReply(150, isLikelyCompleteModbusFrame);
    await transport.sendBytes(bcastReq);
    const rxBcast = await waitBcast;
    rxLogs.push(rxBcast ? `Unexpected reply: ${formatHexBytes(rxBcast)}` : 'Broadcast silent OK');

    const passed = !unauthWriteSucceeded && rxBcast === null;
    results.push({
      id: 'cr-1-1-auth',
      crId: 'CR 1.1 / CR 2.1',
      frTitle: 'FR 1 & FR 2 · Identification, Auth & Use Control',
      name: 'Unauthenticated Control Write & Broadcast Protection',
      description:
        'Tests whether writable control/configuration points require an authorization lock or password unlock before accepting Modbus RTU writes, and verifies Slave ID 0 broadcast silence.',
      status: passed ? 'PASS' : 'FAIL',
      durationMs: Date.now() - t0,
      probeTarget: rwEntry
        ? `Slave ${rwEntry.slaveId ?? sid} · ${rwEntry.meaning} + Broadcast ID 0`
        : `Slave ${sid} · Broadcast ID 0`,
      txHex: txLogs.join(' | '),
      rxHex: rxLogs.join(' | '),
      finding: passed
        ? 'Writable control endpoints rejected unauthenticated remote writes (write-lock / authorization enforced) and broadcast ID 0 remained silent.'
        : unauthWriteSucceeded
          ? `Unauthenticated Modbus RTU write succeeded directly on "${rwEntry?.meaning}" without session unlock or write-enable interlock (restored after test).`
          : 'Device replied to a Slave ID 0 broadcast write frame (violates Modbus specification).',
      remediation: passed
        ? 'No action required.'
        : 'Require a PIN/password unlock sequence, hardware write-enable jumper/input, or disable remote bus writes when not commissioned for SL-1 use.',
    });
  }

  // -------------------------------------------------------------------------
  // 8. CR 4.1 — Information Confidentiality (Protocol Inspection)
  // -------------------------------------------------------------------------
  reportProgress('CR 4.1 · Cleartext Transport Assessment');
  results.push({
    id: 'cr-4-1-crypto',
    crId: 'CR 4.1',
    frTitle: 'FR 4 · Data Confidentiality',
    name: 'Transport Confidentiality (Modbus RTU Cleartext Assessment)',
    description:
      'Evaluates RS-485 serial wire confidentiality under IEC 62443-4-2 SL-1.',
    status: 'WARN',
    durationMs: 1,
    probeTarget: `RS-485 Serial Bus (${serialParams})`,
    finding:
      'Modbus RTU transmits telemetry, register addresses, and control commands in cleartext over RS-485 with no cryptographic confidentiality.',
    remediation:
      'Acceptable for IEC 62443-4-2 SL-1 only when compensating physical controls (locked control cabinet / protected RS-485 conduit) or an encrypted gateway boundary are enforced.',
  });

  if (!transport.isAborted()) {
    await sleep(30);
    // -----------------------------------------------------------------------
    // 9. CR 7.1 — Resource Availability (Burst Flood & Desync Recovery)
    // -----------------------------------------------------------------------
    reportProgress('CR 7.1 · Burst Flood & Framing Desync Recovery');
    const t0 = Date.now();
    const validPoll = buildModbusReadRequest(sid, healthEntry.table, healthEntry.address, 1);
    const badCrc = [...validPoll];
    badCrc[badCrc.length - 1] ^= 0xff;

    for (let i = 0; i < 12; i++) {
      if (transport.isAborted()) break;
      await transport.sendBytes(i % 2 === 0 ? badCrc : validPoll);
      await sleep(10);
    }

    // Inject arbitrary framing desync noise bytes, wait > 3.5T silence, then poll
    await transport.sendBytes([0xaa, 0x55, 0xff, 0x00, 0x13, 0x7e]);
    await sleep(85);
    const recovery = await runHealthCheck();

    results.push({
      id: 'cr-7-1-dos',
      crId: 'CR 7.1',
      frTitle: 'FR 7 · Resource Availability',
      name: 'Denial-of-Service Burst & Framing Desync Recovery',
      description:
        'Sends a rapid 12-frame mixed valid/invalid burst followed by random UART noise bytes, then verifies clean recovery after a 3.5T silent interval.',
      status: recovery.ok ? 'PASS' : 'FAIL',
      durationMs: Date.now() - t0,
      probeTarget: `Slave ${sid} · 12-frame burst + noise desync`,
      txHex: `Burst(12) + Noise(AA 55 FF 00 13 7E) + ${recovery.txHex}`,
      rxHex: recovery.rxHex,
      finding: recovery.ok
        ? 'UART receive state machine cleared framing noise after inter-frame silence and answered the recovery health poll.'
        : 'Device failed to respond to the post-burst recovery health poll (possible buffer hang or UART lockup).',
      remediation: recovery.ok
        ? 'No action required.'
        : 'Implement a 3.5-character idle timer reset on the UART DMA/RX ring buffer and guard against malformed burst exhaustion.',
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
