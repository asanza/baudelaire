import type { BfiModeId, BfiRunRequest } from '../types/bfi';
import type { SimulatorSecurityProfile } from '../types/modbusSecurity';
import { computeModbusTimingBounds } from './bfiClient';
import { computeModbusCrc16, verifyModbusCrc16 } from './serialProtocol';

/**
 * Simulates a WeAct BlackPill STM32F411CEU6 running the Zephyr BFI-1 firmware
 * over USB CDC ACM (`BFI/1.0` NDJSON), so users can test the Hardware Bench and
 * BFI-accelerated IEC 62443 audit without flashing hardware first.
 */
export class BfiBlackpillSimulator {
  private securityProfile: SimulatorSecurityProfile = 'unprotected';
  private lineBuffer = '';
  private abortRequested = false;
  private activeTimers: number[] = [];

  public setSecurityProfile(profile: SimulatorSecurityProfile): void {
    this.securityProfile = profile;
  }

  public reset(): void {
    this.lineBuffer = '';
    this.abortRequested = false;
    this.clearTimers();
  }

  public clearTimers(): void {
    for (const id of this.activeTimers) {
      window.clearTimeout(id);
    }
    this.activeTimers = [];
  }

  public handleIncomingBytes(
    bytes: number[],
    emitLine: (jsonLine: string) => void
  ): void {
    this.lineBuffer += new TextDecoder().decode(new Uint8Array(bytes));
    let nl = this.lineBuffer.indexOf('\n');
    while (nl !== -1) {
      const line = this.lineBuffer.slice(0, nl).trim();
      this.lineBuffer = this.lineBuffer.slice(nl + 1);
      if (line.startsWith('{')) {
        this.processCommand(line, emitLine);
      }
      nl = this.lineBuffer.indexOf('\n');
    }
  }

  private schedule(ms: number, fn: () => void): void {
    const id = window.setTimeout(() => {
      this.activeTimers = this.activeTimers.filter((t) => t !== id);
      fn();
    }, ms);
    this.activeTimers.push(id);
  }

  private processCommand(raw: string, emitLine: (jsonLine: string) => void): void {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      emitLine(JSON.stringify({ event: 'error', message: 'Invalid JSON syntax' }));
      return;
    }

    const cmd = String(parsed.cmd || '');
    if (cmd === 'hello') {
      this.schedule(18, () => {
        emitLine(
          JSON.stringify({
            bfi: '1.0',
            ok: true,
            board: 'BFI-1-BlackPill-F411CE (Sim)',
            fw: '1.0.0',
            mcu: 'STM32F411CEU6',
            uid: '38002A001451393238363531',
            features: [
              'timing_profile',
              '1.5t_gap',
              'collide_us',
              'uart_bit_faults',
              'line_saturation',
              'fuzz_sweep',
              'bus_short',
              'batch_replay',
              'pin_check',
            ],
          })
        );
      });
      return;
    }

    if (cmd === 'ping') {
      this.schedule(8, () => {
        emitLine(JSON.stringify({ bfi: '1.0', ok: true, event: 'pong', uptime_ms: Math.round(performance.now()) }));
      });
      return;
    }

    if (cmd === 'pin_check') {
      this.schedule(25, () => {
        emitLine(
          JSON.stringify({
            event: 'pin_check',
            ok: true,
            rx_idle_high: true,
            de_toggle_ok: true,
            cpu_mhz: 96,
          })
        );
      });
      return;
    }

    if (cmd === 'abort') {
      this.abortRequested = true;
      this.clearTimers();
      emitLine(JSON.stringify({ event: 'aborted', ok: true }));
      return;
    }

    if (cmd === 'run') {
      this.abortRequested = false;
      this.clearTimers();
      const req = parsed as unknown as BfiRunRequest;
      this.simulateRun(req, emitLine);
      return;
    }

    emitLine(JSON.stringify({ event: 'error', message: `Unknown command: ${cmd}` }));
  }

  private simulateRun(req: BfiRunRequest, emitLine: (jsonLine: string) => void): void {
    const mode = req.mode as BfiModeId;
    const baud = req.baud || 115200;
    const { t35Us } = computeModbusTimingBounds(baud, req.parity || 'none', req.stop_bits || 1);
    const hardened = this.securityProfile === 'hardened';

    if (mode === 'timing_profile') {
      const cycles = Math.min(5000, Math.max(5, req.cycles || 1000));
      const baseUs = baud >= 115200 ? 420 : baud >= 38400 ? 940 : 2150;
      const allTurnarounds: number[] = [];
      for (let i = 0; i < cycles; i++) {
        const ta = Math.round(baseUs + Math.sin(i * 0.25) * 35 + Math.random() * 95);
        allTurnarounds.push(ta);
      }

      const chunks = 20;
      let chunk = 0;
      const emitChunk = () => {
        if (this.abortRequested) return;
        chunk++;
        const done = Math.min(cycles, Math.round((cycles * chunk) / chunks));
        const idx = Math.max(0, done - 1);
        const ta = allTurnarounds[idx] ?? baseUs;

        emitLine(
          JSON.stringify({
            event: 'sample',
            idx,
            status: 'ok',
            turnaround_us: ta,
            frame_us: ta + Math.round((7 * 11 * 1_000_000) / baud),
            rx_len: 7,
          })
        );
        emitLine(JSON.stringify({ event: 'progress', done, total: cycles }));

        if (chunk < chunks) {
          this.schedule(35, emitChunk);
        } else {
          const sorted = [...allTurnarounds].sort((a, b) => a - b);
          const sum = sorted.reduce((acc, v) => acc + v, 0);
          const min = sorted[0] ?? 0;
          const max = sorted[sorted.length - 1] ?? 0;
          const p50 = sorted[Math.floor(sorted.length * 0.5)] ?? min;
          const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? max;
          emitLine(
            JSON.stringify({
              event: 'result',
              mode: 'timing_profile',
              ok: true,
              aborted: false,
              cycles,
              ok_count: cycles,
              timeout_count: 0,
              crc_error_count: 0,
              exception_count: 0,
              min_turnaround_us: min,
              avg_turnaround_us: Math.round(sum / Math.max(1, sorted.length)),
              p50_turnaround_us: p50,
              p95_turnaround_us: p95,
              max_turnaround_us: max,
              jitter_us: max - min,
              post_health_ok: true,
            })
          );
        }
      };

      this.schedule(35, emitChunk);
      return;
    }

    if (mode === 'intra_frame_gap') {
      const gaps = req.gap_us_list?.length ? req.gap_us_list : [800, 1500, 1750, 2500, 4000];
      const steps = gaps.map((gap) => {
        // Hardened rejects strictly beyond t3.5; unprotected accepts sloppy intra-frame gaps
        const accepted = hardened ? gap <= t35Us : gap <= t35Us * 2.2;
        return {
          gap_us: gap,
          outcome: accepted ? 'accepted' : 'ignored',
          rx_len: accepted ? 7 : 0,
          turnaround_us: accepted ? 465 : 0,
        };
      });
      const acceptedOverT35 = steps.filter((s) => s.gap_us > t35Us && s.outcome === 'accepted').length;

      gaps.forEach((_, idx) => {
        this.schedule((idx + 1) * 75, () => {
          if (this.abortRequested) return;
          emitLine(JSON.stringify({ event: 'progress', done: idx + 1, total: gaps.length }));
          if (idx === gaps.length - 1) {
            emitLine(
              JSON.stringify({
                event: 'result',
                mode: 'intra_frame_gap',
                ok: true,
                aborted: false,
                split_at: req.split_at || 4,
                t35_us: t35Us,
                accepted_over_t35: acceptedOverT35,
                post_health_ok: true,
                post_latency_us: 438,
                steps,
              })
            );
          }
        });
      });
      return;
    }

    if (mode === 'turnaround_collide') {
      const cycles = Math.min(2000, Math.max(1, req.cycles || 200));
      const delayUs = req.delay_us || 250;
      const chunks = 10;
      for (let i = 1; i <= chunks; i++) {
        this.schedule(i * 55, () => {
          if (this.abortRequested) return;
          const done = Math.min(cycles, Math.round((cycles * i) / chunks));
          emitLine(JSON.stringify({ event: 'progress', done, total: cycles }));
          if (i === chunks) {
            emitLine(
              JSON.stringify({
                event: 'result',
                mode: 'turnaround_collide',
                ok: hardened,
                aborted: false,
                cycles,
                delay_us: delayUs,
                edges_caught: cycles,
                min_turnaround_us: 392,
                max_turnaround_us: 544,
                post_health_ok: hardened,
                post_latency_us: hardened ? 470 : 0,
              })
            );
          }
        });
      }
      return;
    }

    if (mode === 'uart_bit_faults') {
      const vectors = [
        { name: 'UART BREAK Pulse', fault_ignored: true, recovered: true, recovery_us: 455 },
        { name: 'Parity Bit Inversion', fault_ignored: hardened, recovered: hardened, recovery_us: hardened ? 480 : 0 },
        { name: '2-Byte Runt Frame', fault_ignored: true, recovered: true, recovery_us: 440 },
        { name: 'CRC-16 Bit Flip', fault_ignored: true, recovered: true, recovery_us: 430 },
      ];
      for (let i = 1; i <= 4; i++) {
        this.schedule(i * 95, () => {
          if (this.abortRequested) return;
          emitLine(JSON.stringify({ event: 'progress', done: i, total: 4 }));
          if (i === 4) {
            emitLine(
              JSON.stringify({
                event: 'result',
                mode: 'uart_bit_faults',
                ok: hardened,
                aborted: false,
                break_us: req.break_us || 2000,
                post_health_ok: hardened,
                post_latency_us: hardened ? 430 : 0,
                vectors,
              })
            );
          }
        });
      }
      return;
    }

    if (mode === 'line_saturation') {
      const cycles = Math.min(100000, Math.max(1, req.cycles || 5000));
      const estWireMs = Math.round((cycles * 9 * 11 * 1000) / Math.max(300, baud));
      const chunks = 12;
      for (let i = 1; i <= chunks; i++) {
        this.schedule(i * 50, () => {
          if (this.abortRequested) return;
          const done = Math.min(cycles, Math.round((cycles * i) / chunks));
          emitLine(JSON.stringify({ event: 'progress', done, total: cycles }));
          if (i === chunks) {
            emitLine(
              JSON.stringify({
                event: 'result',
                mode: 'line_saturation',
                ok: true,
                aborted: false,
                frames_sent: cycles,
                elapsed_ms: estWireMs,
                inter_frame_us: req.inter_frame_us || 0,
                post_health_ok: true,
                post_latency_us: 495,
              })
            );
          }
        });
      }
      return;
    }

    if (mode === 'fuzz_sweep') {
      const cycles = Math.min(50000, Math.max(1, req.cycles || 2500));
      const chunks = 12;
      for (let i = 1; i <= chunks; i++) {
        this.schedule(i * 55, () => {
          if (this.abortRequested) return;
          const done = Math.min(cycles, Math.round((cycles * i) / chunks));
          emitLine(JSON.stringify({ event: 'progress', done, total: cycles }));
          if (i === chunks) {
            emitLine(
              JSON.stringify({
                event: 'result',
                mode: 'fuzz_sweep',
                ok: true,
                aborted: false,
                frames_sent: cycles,
                seed: req.seed || 0x5eed42a1,
                checkpoint_fails: 0,
                first_fail_from: 0,
                first_fail_to: 0,
                post_health_ok: true,
                post_latency_us: 462,
              })
            );
          }
        });
      }
      return;
    }

    if (mode === 'batch_replay') {
      const rawFrames = (req.frames_hex || '')
        .split(/[;,|]+/)
        .map((s) => s.replace(/[^0-9a-fA-F]/g, ''))
        .filter((s) => s.length >= 2)
        .slice(0, 64)
        .map((hex) => {
          const bytes: number[] = [];
          for (let i = 0; i + 1 < hex.length; i += 2) {
            bytes.push(parseInt(hex.slice(i, i + 2), 16));
          }
          return bytes;
        });

      const verifyReplies = req.verify_replies !== false;
      const total = Math.max(1, rawFrames.length);
      const chunks = Math.min(8, total);

      for (let c = 1; c <= chunks; c++) {
        this.schedule(c * 40, () => {
          if (this.abortRequested) return;
          const done = Math.min(total, Math.round((total * c) / chunks));
          emitLine(JSON.stringify({ event: 'progress', done, total }));
          if (c < chunks) return;

          let okCnt = 0;
          let excCnt = 0;
          let timeoutCnt = 0;
          const outcomes: string[] = [];

          rawFrames.forEach((f, idx) => {
            if (!verifyReplies) return;
            const validCrc = f.length >= 4 && verifyModbusCrc16(f);
            const targetSid = req.slave || 1;
            const sid = f[0] ?? 0;

            if (!validCrc || sid === 0 || sid !== targetSid) {
              timeoutCnt++;
              outcomes.push('T');
              return;
            }

            const fc = f[1] ?? 0;
            const unsupportedFc = fc > 0x10 || fc === 0x07 || fc === 0x0b || fc === 0x0c;
            const badFc05 = fc === 0x05 && f.length >= 6 && !((f[4] === 0xff && f[5] === 0x00) || (f[4] === 0x00 && f[5] === 0x00));
            const oversizedOrBadCount =
              f.length > 256 ||
              (fc === 0x10 && f.length >= 7 && f[6] !== ((f[4] << 8) | f[5]) * 2);
            const qty = f.length >= 6 ? (f[4] << 8) | f[5] : 0;
            const badQty = (fc === 0x03 || fc === 0x04) && (qty === 0 || qty > 125 || f.length !== 8);

            if (!hardened && (fc === 0x08 || badFc05)) {
              okCnt++;
              outcomes.push('O');
              const respPdu = [sid, fc, 0x00, 0x00];
              const [lo, hi] = computeModbusCrc16(respPdu);
              const rxHex = [...respPdu, lo, hi]
                .map((b) => b.toString(16).padStart(2, '0').toUpperCase())
                .join('');
              emitLine(
                JSON.stringify({
                  event: 'sample',
                  idx,
                  status: 'ok',
                  turnaround_us: 450,
                  frame_us: 950,
                  rx_len: respPdu.length + 2,
                  rx_hex: rxHex,
                })
              );
              return;
            }

            if (unsupportedFc || badFc05 || oversizedOrBadCount || badQty) {
              excCnt++;
              const code = unsupportedFc ? 0x01 : badQty || badFc05 || oversizedOrBadCount ? 0x03 : 0x02;
              outcomes.push(`E${code.toString(16).padStart(2, '0').toUpperCase()}`);
              return;
            }

            excCnt++;
            outcomes.push('E02');
          });

          emitLine(
            JSON.stringify({
              event: 'result',
              mode: 'batch_replay',
              ok: true,
              aborted: false,
              verify_replies: verifyReplies,
              frames_sent: rawFrames.length,
              elapsed_ms: rawFrames.length * (verifyReplies ? 12 : 2),
              ok_count: okCnt,
              exception_count: excCnt,
              timeout_count: timeoutCnt,
              crc_error_count: 0,
              post_health_ok: true,
              post_latency_us: 445,
              outcomes: outcomes.join(','),
            })
          );
        });
      }
      return;
    }

    // bus_short
    this.schedule(140, () => {
      if (this.abortRequested) return;
      emitLine(JSON.stringify({ event: 'progress', done: 1, total: 2 }));
    });
    this.schedule(320, () => {
      if (this.abortRequested) return;
      emitLine(JSON.stringify({ event: 'progress', done: 2, total: 2 }));
      emitLine(
        JSON.stringify({
          event: 'result',
          mode: 'bus_short',
          ok: true,
          aborted: false,
          short_ms: req.short_ms || 250,
          pre_health_ok: true,
          pre_latency_us: 432,
          post_health_ok: true,
          post_latency_us: 518,
        })
      );
    });
  }
}
