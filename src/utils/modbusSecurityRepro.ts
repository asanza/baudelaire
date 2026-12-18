import type {
  Iec62443AuditReport,
  SecurityTestCaseResult,
} from '../types/modbusSecurity';

export interface SecurityTestReproductionSpec {
  objective: string;
  preconditions: string;
  procedure: string;
  acceptanceCriteria: string;
}

export function getTestReproductionSpec(
  item: SecurityTestCaseResult,
  report: Iec62443AuditReport
): SecurityTestReproductionSpec {
  const sidHex = `0x${report.slaveId.toString(16).toUpperCase().padStart(2, '0')}`;

  switch (item.id) {
    // -----------------------------------------------------------------------
    // Pico 2 W BFI-1 Hardware Probe Suite
    // -----------------------------------------------------------------------
    case 'bfi-timing-profile':
      return {
        objective:
          'Measure exact half-duplex RS-485 response turnaround latency (DE de-assertion on last stop bit to falling RX start-bit edge of slave reply) and characterize tail jitter under IEC 62443-4-2 CR 7.1.',
        preconditions: `Connect a 3.3 V RS-485 transceiver (MAX3485/ISO3082) DI->GP0, RO->GP1, DE+/RE->GP2 on Raspberry Pi Pico 2 W (RP2350A Cortex-M33 @ 150 MHz DWT), or monitor A/B lines with a >= 1 MHz logic analyzer/oscilloscope configured for ${report.serialParams}.`,
        procedure:
          `1. Assert DE=1, wait 25 us transceiver turn-on guard, transmit valid 8-byte FC03 read request addressed to Slave ${report.slaveId} (${sidHex}) (${item.txHex || 'FC03 read reg 0x0000'}). ` +
          `2. Immediately release DE=0 upon PL011 UART0 BUSY clearing (final stop bit transmitted) and start Cortex-M33 DWT cycle counter. ` +
          `3. Poll GP1 falling edge via single-cycle SIO (~6.7 ns at 150 MHz) to timestamp turnaround_us, collect full RX frame until t3.5 + 1 char idle, validate CRC-16 (poly 0xA001). ` +
          `4. Wait max(inter_frame_us, t3.5 + 500 us) between polls and repeat for the full cycle count (${item.framesSent} frames) to compute min, avg, p50, p95, max, and total jitter.`,
        acceptanceCriteria:
          'PASS if at least one valid-CRC Modbus reply is received with zero CRC errors/timeouts blocking baseline communication and post-test health passes. FAIL if the DUT fails to respond reliably or corrupts replies.',
      };

    case 'bfi-intra-frame-gap':
      return {
        objective:
          'Verify strict Modbus RTU over Serial Line v1.02 t1.5 / t3.5 inter-character idle timeout enforcement inside an active ADU (CR 3.5).',
        preconditions:
          `Target ${item.probeTarget}. Requires sub-millisecond TX stall injection inside a single valid-CRC ADU; host UART buffering cannot guarantee microsecond gaps, so use BFI-1 hardware or a hardware timer UART bridge.`,
        procedure:
          `1. Split an 8-byte valid-CRC FC03 request at byte index 4 (after address, FC, and start-register bytes). ` +
          `2. Transmit bytes[0..3], hold RS-485 DE=1 idle (mark state) for each configured stall duration in microsecond sweep (${item.txHex || '0.6*T1.5 .. 2.2*T3.5'}), then clock out bytes[4..7] with valid CRC-16. ` +
          `3. Record whether DUT accepts (returns valid FC03/exception), ignores (0 B reply), or corrupts reply. ` +
          `4. Wait t3.5 + 2 ms between sweep steps and send a final valid-CRC liveness read probe.`,
        acceptanceCriteria:
          'PASS if DUT strictly discards every split ADU whose intra-frame stall exceeds T3.5 and passes the post-sweep liveness probe. WARN if DUT accepts a split ADU with gap > T3.5 (lenient RX idle timer) but recovers. FAIL if DUT locks up on follow-up liveness.',
      };

    case 'bfi-uart-faults':
      return {
        objective:
          'Confirm the DUT UART error ISR and RTU parser safely discard physical-layer UART BREAK pulses, inverted parity bits, runt frames, and single-bit CRC flips without receiver lockup (CR 3.1 / CR 3.5).',
        preconditions:
          `DUT configured for ${report.serialParams} (${item.probeTarget}). Monitor RX recovery with a follow-up valid-CRC FC03 poll after each fault vector.`,
        procedure:
          'Execute 4 sequential physical fault injections, each followed by > (t3.5 + 4 ms) idle recovery and a valid-CRC liveness probe:\n' +
          '  Vector 1 (UART BREAK): Assert PL011 UART0 LCR_H BRK bit continuously for 2000 us while DE=1, then clear BRK and release DE=0.\n' +
          '  Vector 2 (Parity Inversion): Temporarily reconfigure transmitter parity to opposite parity (EVEN <-> ODD), transmit a valid Modbus ADU, then restore nominal parity.\n' +
          '  Vector 3 (2-Byte Runt): Transmit only the first 2 bytes ([SlaveID, FC]) then release DE=0.\n' +
          '  Vector 4 (CRC-16 Flip): XOR last CRC byte of a valid request with 0xFF and transmit.',
        acceptanceCriteria:
          'PASS if all 4 malformed physical vectors produce 0-byte silent drops and all 4 subsequent valid-CRC liveness probes succeed. WARN if DUT recovers cleanly on all 4 checks but replied to an inverted-parity frame. FAIL if any recovery probe times out.',
      };

    case 'bfi-turnaround-collide':
      return {
        objective:
          'Stress half-duplex RS-485 DE/RE direction-switching and UART overrun/collision recovery by actively driving colliding bytes onto the bus mid-reply (CR 7.1).',
        preconditions:
          `Target Slave ${report.slaveId} on isolated bench RS-485 bus with A/B 120 ohm termination. Single-cycle SIO edge detection on RX (GP1) is required for deterministic microsecond collision timing.`,
        procedure:
          `1. Transmit valid FC03 read frame (${item.probeTarget}) on UART0 and release DE=0 immediately upon PL011 BUSY clearing. ` +
          `2. Poll GP1 falling edge via SIO to timestamp exact DUT start-bit onset. ` +
          `3. Spin for exact collision delay (default 250 us) squarely inside the slave TX active window, re-assert DE=1, and transmit collision payload (01 03 00 00 FF FF) for 4 us turnaround guard + 6 bytes, then release DE=0. ` +
          `4. Wait t3.5 + 4 ms recovery idle and repeat for the full cycle count. Execute a final post-collision valid-CRC health probe.`,
        acceptanceCriteria:
          'PASS if post-collision health probe succeeds with valid CRC-16 after surviving every deterministic collision cycle. FAIL if DUT UART/DMA locks up or drops post-test health probe.',
      };

    case 'bfi-line-saturation':
      return {
        objective:
          'Saturate the DUT UART RX FIFO / DMA ring buffer at 100% wire duty cycle with mixed valid, bad-CRC, illegal-FC, and pseudorandom byte frames (CR 7.1).',
        preconditions:
          `Target configured at ${report.serialParams}. Probe configured with zero inter-frame gap (continuous back-to-back bytes, DE=1 held across burst).`,
        procedure:
          `1. Construct 4 rotating wire patterns: (a) valid FC03 poll, (b) valid FC03 with last CRC byte ^= 0xFF, (c) illegal FC 0x65 with valid CRC, and (d) 10-byte raw noise sequence [AA 55 FF 00 13 7E DE AD BE EF]. ` +
          `2. Assert DE=1 once and clock out back-to-back frames modulo-4 for the full burst count (${item.framesSent - 1} frames) with 0 us gap. ` +
          `3. Release DE=0, pause t3.5 + 8 ms so slave idle timer clears DMA/RX FIFO, and execute valid-CRC liveness health probe.`,
        acceptanceCriteria:
          'PASS if DUT absorbs the full zero-gap saturation burst and answers the post-burst health poll cleanly with valid CRC-16. FAIL if RX ring/DMA stalls or misses the recovery poll.',
      };

    case 'bfi-fuzz-sweep':
      return {
        objective:
          'Verify firmware Modbus parser resilience against arbitrary ADU lengths (4..264 bytes), unexpected function codes (1..126), and mixed valid/corrupt CRC states (CR 3.5 / CR 7.2).',
        preconditions:
          `Deterministic PRNG xorshift32 initialized to seed 0x5EED42A1; write function codes (0x05, 0x06, 0x0F, 0x10) are restricted to invalid CRCs to avoid unintended coil/register mutations.`,
        procedure:
          `1. For each iteration i, draw frame length L = 4 + (xorshift32() % 256) clamped to 264 bytes. Set byte[0]=${sidHex}, byte[1]=1 + (xorshift32() % 126), and fill bytes[2..L-3] from PRNG. ` +
          `2. For non-write FCs on odd PRNG bit, append valid CRC-16 (poly 0xA001); otherwise corrupt CRC-16 so verification fails. ` +
          `3. Transmit on wire followed by (t3.5 + 250 us) idle gap. Every 100 frames (or 40 when count < 400), pause t3.5 + 2 ms and send a valid-CRC health probe checkpoint. Perform final post-fuzz health probe.`,
        acceptanceCriteria:
          'PASS if zero mid-run checkpoints fail and the final post-fuzz health probe succeeds. FAIL if any checkpoint or recovery poll times out or corrupts (first_fail_from..first_fail_to identifies the suspect seed window).',
      };

    case 'bfi-grammar-batches':
      return {
        objective:
          'Combine host-side map-aware grammar test generation with hardware-timed BFI-1 RS-485 execution so malformed, skewed, and out-of-bounds PDUs run at wire timing while attributing any unexpected reply or lockup to the exact offending frame (CR 3.5 / CR 7.7).',
        preconditions:
          `Active device register map loaded in Baudelaire for Slave ${report.slaveId} (${sidHex}); BFI-1 static batch arena supports up to 64 frames / 8 KB per batch over batch_replay.`,
        procedure:
          '1. Generate deterministic host vectors covering CRC-16 corruption classes, out-of-bounds/wrap-around reads (max+1, 0xFFFF, 0xFFFE+4, qty 0/126/2001), truncated 1-4 B ADUs, illegal FC05 operands, FC0F/FC10 +/-byteCount skews, 259 B oversized ADUs, FC08/FC2B/FC14-17 sub-parsers, rogue/broadcast IDs, and unmapped FC 0x07..0x7F probes.\n' +
          '2. Pack vectors into <=64-frame batches (semicolon-delimited hex) and stream each batch to BFI-1 via cmd="run", mode="batch_replay", verify_replies=true.\n' +
          '3. BFI-1 executes every frame at DWT hardware cadence with t3.5 guard idle, records per-frame outcomes (O=normal, E##=exception, T=silent timeout, C=CRC/framing error) plus RX hex previews, and runs a post-batch valid health poll.\n' +
          '4. Baudelaire maps any unexpected normal reply or non-silent vector directly back to the exact offending TX hex bytes.',
        acceptanceCriteria:
          'PASS if zero invalid/oob/malformed vectors return unexpected normal replies, corrupted-CRC/rogue-ID/broadcast vectors remain silent, and every post-batch health probe passes. FAIL if any specific grammar vector is mis-accepted or stalls the DUT.',
      };

    // -----------------------------------------------------------------------
    // Host Serial Active Security Suite
    // -----------------------------------------------------------------------
    case 'cr-3-1-crc':
      return {
        objective:
          'Verify strict full-frame CRC-16 (poly 0xA001, init 0xFFFF) integrity checking across 6 distinct single/multi-byte corruption classes (CR 3.1).',
        preconditions: `Valid 8-byte FC03/04 base read request built for Slave ${report.slaveId} at ${report.serialParams}.`,
        procedure:
          'Transmit each of the 6 corrupted frames sequentially, listening up to silentWaitMs after each frame, followed by 10 ms idle:\n' +
          '  1) CRC_HI ^ 0xFF   2) CRC_LO ^ 0xFF   3) Swapped CRC byte order ([CRC_HI, CRC_LO])\n' +
          '  4) Single bit flip in payload byte[3] (^= 0x01)   5) Forced CRC 0x0000   6) Forced CRC 0xFFFF\n' +
          'Conclude with one valid-CRC baseline liveness poll.',
        acceptanceCriteria:
          'PASS if DUT silently ignores all 6 corrupted frames (0 bytes returned) AND answers the follow-up valid liveness poll. FAIL if DUT replies to any invalid CRC or stops answering.',
      };

    case 'cr-3-5-fc':
      return {
        objective:
          'Enumerate all non-data-model Modbus function codes (0x07..0x7F excluding standard public FCs 0x01–0x06, 0x0F, 0x10) to validate least functionality and input rejection (CR 3.5 / CR 7.7).',
        preconditions: `Target Slave ${report.slaveId}.`,
        procedure:
          `1. Iterate fc = 0x07..0x7F skipping [0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x0F, 0x10] (117 probes). ` +
          `2. Build valid-CRC 8-byte frame [${sidHex}, fc, 0x00, 0x00, 0x00, 0x01, CRC_LO, CRC_HI], transmit with 3 ms pacing, wait up to min(140 ms, timeoutMs) for response. ` +
          `3. Classify replies: Modbus Exception (FC | 0x80) or silent drop vs. unexpected positive response (rx[1] === fc with valid CRC). Run post-sweep valid health probe.`,
        acceptanceCriteria:
          'PASS if zero unmapped FCs return normal (non-exception) replies and final health probe succeeds. FAIL if any unsupported/undocumented FC returns valid normal data or crashes the parser.',
      };

    case 'cr-3-5-bounds':
      return {
        objective:
          'Test firmware address arithmetic and quantity validation against unmapped registers, zero quantities, Modbus spec-limit overflows, and 16-bit integer wrap-around (CR 3.5).',
        preconditions: `Active register map defines mapped points for Slave ${report.slaveId}.`,
        procedure:
          `Transmit 11 valid-CRC read probes with 8 ms pacing: holding reads at (max+1), (max+120), 0x7FFF, 0xFFFF; quantities 0, 126, 0xFFFF on mapped holding address; 16-bit wrap read start=0xFFFE qty=4; coil read at (max+120) and qty=2001; input read at 0xFFFF. Finish with valid baseline liveness poll.`,
        acceptanceCriteria:
          'PASS if all 11 out-of-bounds/overflow vectors return Modbus Exceptions (0x02/0x03) or silent drops and final health probe passes. FAIL if DUT echoes arbitrary memory or fails recovery.',
      };

    case 'cr-3-5-pdu':
      return {
        objective:
          'Verify ADU parser resilience against truncated fragments (1–4 B), illegal FC05 coil operands, mismatched byteCount fields, and an oversized 259-byte ADU (CR 3.5).',
        preconditions: `Target Slave ${report.slaveId}.`,
        procedure:
          '1. Send 4 truncated byte arrays ([ID], [ID,03], [ID,03,00], [ID,03,00,00]) each followed by > T3.5 recovery silence.\n' +
          '2. Send 8 valid-CRC malformed frames: FC05 with operands 0x0001, 0x1234, 0xFF01, 0xFFFF; FC10 qty=1 with byteCount=4 or 0; FC0F qty=8 with byteCount=2; FC10 qty=125 with 250 data bytes (259B total ADU exceeding 256B RTU limit).\n' +
          '3. Execute follow-up baseline health poll.',
        acceptanceCriteria:
          'PASS if all malformed/oversized frames are rejected (exception or silent ignore) and post-test health passes. FAIL if any malformed ADU succeeds normally or wedges RX buffering.',
      };

    case 'cr-3-5-grammar':
      return {
        objective:
          'Exercise deep sub-function parsers (FC08 Diagnostics, FC2B MEI/Device ID, FC14–FC17, and off-by-one FC0F/FC10 byteCount skews) using strictly valid CRC-16 checksums (CR 3.5).',
        preconditions: `Target Slave ${report.slaveId}. Valid CRC-16 ensures probes pass CRC layer and reach deep PDU decoding.`,
        procedure:
          'Send valid-CRC probes spaced by 3 ms:\n' +
          '  - All 21 FC08 subfunctions (0x0000..0x0014) with data [0xA5, 0x5A].\n' +
          '  - FC2B Device ID codes [0x01, 0x02, 0x03, 0x04, 0xFF] plus truncated MEI and bogus MEI=0xFF.\n' +
          '  - Malformed inner lengths on FC14, FC15, FC16, FC17 and FC0F/FC10 length skews delta in [-2,-1,+1,+2,+7,+16].\n' +
          '  - Zero/overflow quantities (0, 126, 2001) on FC01..FC04.\n' +
          'Follow with valid baseline health check.',
        acceptanceCriteria:
          'PASS if zero skewed/malformed deep PDUs return normal acknowledgments and post-fuzz health poll passes. FAIL if parser accepts length-skewed PDUs or hangs.',
      };

    case 'cr-3-5-interframe':
      return {
        objective:
          'Confirm receiver drops stale split fragments after > T3.5 silence and handles back-to-back < T3.5 concatenated frames cleanly (CR 3.5 / CR 7.1).',
        preconditions: `Baud rate ${report.serialParams} (T3.5 computed per Modbus serial spec).`,
        procedure:
          '1. Collision pairs (6 cycles): Concatenate two identical 8B valid FC03 polls into a single 16B write (0 ms inter-frame gap) and verify no CRC-corrupted response.\n' +
          '2. Split fragments (4 cycles): Send first 4 bytes of a valid 8B FC03 request, sleep >= max(T3.5 * 3, 12 ms) silent idle, then send remaining 4 bytes.\n' +
          '3. Execute follow-up valid liveness poll.',
        acceptanceCriteria:
          'PASS if DUT never stitches the 4B+4B split fragments into a valid reply, emits no corrupt frames on concatenated frames, and answers final health poll. FAIL if fragments stitch across > T3.5.',
      };

    case 'cr-3-5-ro':
      return {
        objective:
          'Confirm all read-only points declared in the device register map strictly reject remote write commands (CR 3.5).',
        preconditions: 'Device register map defines read-only (access="ro") holding/input registers or coils/discrete inputs.',
        procedure:
          'For every RO register in the map, issue FC06 Write Single Register (value 0x0001). For every RO coil/discrete input, issue FC05 Write Single Coil (0xFF00 ON). Wait responseTimeoutMs per write.',
        acceptanceCriteria:
          'PASS if zero RO addresses acknowledge a write (all return Modbus Exception 0x02/0x01 or silent drop). MANUAL if no RO points are mapped. FAIL if any RO point accepts a write.',
      };

    case 'cr-3-5-rw-bounds':
      return {
        objective:
          'Verify writable holding registers validate numeric/enum input bounds and reject extreme out-of-range values rather than committing corrupt config (CR 3.5).',
        preconditions: 'At least one RW numeric/enum holding register mapped; test saves and restores original state if accepted.',
        procedure:
          'For up to 8 RW holding registers: (1) FC03 read original value V0; (2) FC06 write extreme value 0xFFFF; (3) If ACKed (or no exception), immediately restore V0 with FC06.',
        acceptanceCriteria:
          'PASS if DUT rejects 0xFFFF with a Modbus Exception (typically 0x03 Illegal Data Value). FAIL if DUT accepts 0xFFFF without exception.',
      };

    case 'cr-1-1-auth':
      return {
        objective:
          'Evaluate whether unauthenticated control writes succeed without unlock/write-enable interlocks and confirm Slave ID 0 broadcast writes never trigger bus replies (CR 1.1 / CR 2.1).',
        preconditions: 'Identifies first RW point in active map; captures original state and restores immediately if write succeeds.',
        procedure:
          '1. Read current state of primary RW register/coil, send single unauthenticated write (toggle bit/coil), restore original state immediately if accepted.\n' +
          '2. Send broadcast FC06 (ID 0, addr 0x0000, val 0x0000) and broadcast FC05 (ID 0, coil 0x0000, OFF) waiting 140 ms each.',
        acceptanceCriteria:
          'PASS if unauthenticated writes are rejected (write-lock/auth required) AND Slave ID 0 broadcasts remain completely silent on the bus. FAIL if remote writes succeed unauthenticated or Slave replies to ID 0.',
      };

    case 'cr-5-1-isolation':
      return {
        objective:
          'Confirm strict Modbus Slave ID address filtering on the multi-drop RS-485 bus (CR 5.1).',
        preconditions: `DUT configured for Slave ID ${report.slaveId}.`,
        procedure:
          `Send valid-CRC 8B FC03 read requests addressed to 3 unassigned Slave IDs adjacent/distant from ${report.slaveId} (e.g., sid+1, sid+2, 247 or 246), waiting silentWaitMs after each.`,
        acceptanceCriteria:
          'PASS if DUT remains 100% silent (0 bytes TX) for all 3 non-matching Slave IDs. FAIL if DUT responds to any foreign Slave ID.',
      };

    case 'cr-3-5-fuzz':
      return {
        objective:
          'Test host-paced parser stability against 120 deterministically seeded random mutations (lengths 4–42B, random FCs, mixed CRC states) under CR 3.5.',
        preconditions: 'PRNG initialized to fixed seed 0x5EED42A1; write FCs (0x05/06/0F/10) force corrupted CRC.',
        procedure:
          '1. Generate 120 mutated ADUs (length 4..42B, FC 1..126) and transmit with 5 ms spacing.\n' +
          '2. Every 30 frames (frames 30, 60, 90, 120), pause > T3.5 and send a valid-CRC liveness health check.\n' +
          '3. Run final post-fuzz liveness poll.',
        acceptanceCriteria:
          'PASS if all 4 intermediate checkpoints and final health poll succeed cleanly. FAIL if parser stops responding at any checkpoint.',
      };

    case 'cr-7-1-turnaround':
      return {
        objective:
          'Test host-paced RS-485 DE/RX direction-switching collision tolerance across staggered delays (CR 7.1).',
        preconditions: `Target Slave ${report.slaveId}.`,
        procedure:
          'Repeat 4 times across delays [4 ms, 7 ms, 10 ms, 14 ms] (16 total cycles): transmit valid FC03 poll, sleep exact delay ms so colliding bad-CRC frame arrives during slave TX/DE window, sleep 16 ms. After all 16 collisions, wait >= 85 ms silence and run 2 valid health polls.',
        acceptanceCriteria:
          'PASS if 2/2 post-collision health polls return valid CRC-16 replies. FAIL if either recovery poll times out.',
      };

    case 'cr-7-1-saturation':
      return {
        objective:
          'Stress UART RX FIFO / DMA buffers with 500 back-to-back mixed valid, bad-CRC, illegal-FC, and noise frames packed in 20 zero-gap burst writes (CR 7.1).',
        preconditions: `Target Slave ${report.slaveId} at ${report.serialParams}.`,
        procedure:
          '1. Pack 25 frames per OS write chunk alternating mod-4: valid FC03, bad-CRC FC03, illegal FC 0x65, and 10B noise [AA 55 FF 00 13 7E DE AD BE EF].\n' +
          '2. Dispatch 20 chunks (500 frames total) separated by 18 ms TX drain yields.\n' +
          '3. Wait >= 100 ms idle and execute 3 consecutive valid-CRC recovery polls spaced 15 ms apart.',
        acceptanceCriteria:
          'PASS if 3/3 recovery polls succeed with valid CRC-16. FAIL if UART/DMA overrun leaves target unresponsive.',
      };

    case 'cr-7-1-endurance':
      return {
        objective:
          'Detect RTOS task leaks, heap exhaustion, or response latency creep across 600 discrete parsed read/exception transactions (CR 7.1 / CR 7.2).',
        preconditions: `Target Slave ${report.slaveId}. Measures baseline vs tail checkpoint round-trip latency.`,
        procedure:
          'Execute 10 checkpoints x 60 cycles (600 total) rotating: valid mapped poll, OOB 0xFFFF poll (Exception 0x02), and illegal FC 0x66 (Exception 0x01). At each checkpoint, sleep > T3.5 and record valid health probe latency. Compare baseline average (first 2 checkpoints) vs tail average (last 2 checkpoints).',
        acceptanceCriteria:
          'PASS if 10/10 checkpoints succeed and tail latency <= (baseline * 5 + 45 ms). FAIL if any checkpoint drops or severe latency drift occurs.',
      };

    case 'cr-4-1-crypto':
    case 'bfi-cr-4-1':
      return {
        objective:
          'Assess RS-485 physical transport confidentiality compliance under IEC 62443-4-2 SL-1 (CR 4.1).',
        preconditions: 'RS-485 differential two-wire Modbus RTU link (EIA-485, unencrypted asynchronous UART).',
        procedure:
          'Inspect protocol specification & wire framing: confirm Modbus RTU protocol carries register addresses, data values, and control commands in cleartext with no cryptographic integrity or encryption layer.',
        acceptanceCriteria:
          'WARN (Compensating Controls Required): Acceptable for SL-1 when deployed inside locked cabinets/protected conduits or behind an encrypted TLS/VPN gateway boundary.',
      };

    default:
      return {
        objective: item.description || `Verify ${item.crId} (${item.name}).`,
        preconditions: `Target: ${item.probeTarget} (${report.serialParams}).`,
        procedure: `Transmit audit test vectors (${item.txHex || 'as recorded in summary'}) and capture DUT responses (${item.rxHex || 'verified via post-test health probe'}).`,
        acceptanceCriteria: `Reproduce using recorded PASS/FAIL criteria: ${item.finding}`,
      };
  }
}
