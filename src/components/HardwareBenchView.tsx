import { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Lock,
  Play,
  Plug,
  Square,
  Terminal,
  Wrench,
  XCircle,
  Zap,
} from 'lucide-react';
import type {
  BfiHelloResponse,
  BfiModeId,
  BfiPinCheckResult,
  BfiProgressEvent,
  BfiRunRequest,
  BfiRunResult,
  BfiSampleEvent,
} from '../types/bfi';
import type { ModbusRegisterMap } from '../types/modbus';
import type { SimulatorSecurityProfile } from '../types/modbusSecurity';
import type { ParityType, SerialPortConfig, StopBitsType } from '../types/serial';
import {
  BFI_MODE_LIMITS,
  buildBfiModbusReadHex,
  computeModbusTimingBounds,
} from '../utils/bfiClient';

interface HardwareBenchViewProps {
  activeMap: ModbusRegisterMap;
  serialConfig: Pick<SerialPortConfig, 'baudRate' | 'dataBits' | 'parity' | 'stopBits'>;
  isConnected: boolean;
  passiveMode: boolean;
  isBfiSimulatorActive: boolean;
  simSecurityProfile: SimulatorSecurityProfile;
  onChangeSimSecurityProfile: (profile: SimulatorSecurityProfile) => void;
  bfiInfo: BfiHelloResponse | null;
  pinCheck: BfiPinCheckResult | null;
  isProbing: boolean;
  isRunning: boolean;
  progress: BfiProgressEvent | null;
  samples: BfiSampleEvent[];
  result: BfiRunResult | null;
  rawLines: string[];
  errorMessage: string | null;
  onProbeBoard: () => void;
  onCheckPins: () => void;
  onRunTest: (req: BfiRunRequest) => void;
  onAbortTest: () => void;
  onConnectClick: () => void;
}

const BFI_MODES: Array<{
  id: BfiModeId;
  label: string;
  summary: string;
}> = [
  {
    id: 'timing_profile',
    label: 'Timing Profiler',
    summary: 'Measures exact DE-drop to RX start-bit turnaround latency in microseconds (min/avg/p50/p95/max/jitter).',
  },
  {
    id: 'intra_frame_gap',
    label: '1.5T / 3.5T Gap Sweep',
    summary: 'Splits an ADU mid-frame and injects exact microsecond stalls to verify t1.5/t3.5 idle timer conformance.',
  },
  {
    id: 'turnaround_collide',
    label: 'Turnaround Collision',
    summary: 'Catches slave RX start bit at ~20 ns resolution, waits delay_us inside reply window, and asserts DE=1.',
  },
  {
    id: 'uart_bit_faults',
    label: 'UART Bit / Break Faults',
    summary: 'Injects hardware BREAK pulse, inverted parity bit, 2-byte runt frame, and CRC flip, then verifies recovery.',
  },
  {
    id: 'line_saturation',
    label: 'Wire Saturation Burst',
    summary: 'Streams back-to-back mixed valid, bad-CRC, illegal-FC, and noise frames at wire cadence.',
  },
  {
    id: 'fuzz_sweep',
    label: 'SRAM Mutation Fuzzer',
    summary: 'Generates seeded 4–264 B mutated ADUs directly from BlackPill SRAM with periodic health checkpoints.',
  },
  {
    id: 'bus_short',
    label: 'Bus Short Recovery',
    summary: 'Pulses PB0 fault MOSFET across A/B (if fitted) for short_ms and checks RS-485 fail-safe recovery.',
  },
];

const BUS_BAUD_OPTIONS = [9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600];

export function HardwareBenchView({
  activeMap,
  serialConfig,
  isConnected,
  passiveMode,
  isBfiSimulatorActive,
  simSecurityProfile,
  onChangeSimSecurityProfile,
  bfiInfo,
  pinCheck,
  isProbing,
  isRunning,
  progress,
  samples,
  result,
  rawLines,
  errorMessage,
  onProbeBoard,
  onCheckPins,
  onRunTest,
  onAbortTest,
  onConnectClick,
}: HardwareBenchViewProps) {
  const [mode, setMode] = useState<BfiModeId>('timing_profile');
  const [targetBaud, setTargetBaud] = useState<number>(serialConfig.baudRate || 115200);
  const [targetParity, setTargetParity] = useState<ParityType>(serialConfig.parity || 'none');
  const [targetStopBits, setTargetStopBits] = useState<StopBitsType>(serialConfig.stopBits || 1);
  const [slaveId, setSlaveId] = useState<number>(activeMap.slaveId || 1);

  const defaultReadHex = useMemo(() => {
    const first = activeMap.entries[0];
    return buildBfiModbusReadHex(
      activeMap.slaveId || 1,
      first?.table || 'holding',
      first?.address ?? 0,
      1
    );
  }, [activeMap]);

  const [reqHex, setReqHex] = useState<string>(defaultReadHex);
  const [collideHex, setCollideHex] = useState<string>('01030000FFFF');
  const [cycles, setCycles] = useState<number>(BFI_MODE_LIMITS.timing_profile.defaultCycles);
  const [timeoutMs, setTimeoutMs] = useState<number>(200);
  const [splitAt, setSplitAt] = useState<number>(4);
  const [gapListText, setGapListText] = useState<string>('450, 750, 1250, 1750, 2500, 3850');
  const [delayUs, setDelayUs] = useState<number>(250);
  const [breakUs, setBreakUs] = useState<number>(2000);
  const [interFrameUs, setInterFrameUs] = useState<number>(0);
  const [shortMs, setShortMs] = useState<number>(250);
  const [seedHex, setSeedHex] = useState<string>('5EED42A1');

  const [hoverSampleIdx, setHoverSampleIdx] = useState<number | null>(null);
  const [rawDrawerOpen, setRawDrawerOpen] = useState(false);

  useEffect(() => {
    setSlaveId(activeMap.slaveId || 1);
    setReqHex(defaultReadHex);
  }, [activeMap.id, activeMap.slaveId, defaultReadHex]);

  const timingBounds = useMemo(
    () => computeModbusTimingBounds(targetBaud, targetParity, targetStopBits),
    [targetBaud, targetParity, targetStopBits]
  );

  const applySuggestedGaps = () => {
    setGapListText(timingBounds.suggestedGapsUs.join(', '));
  };

  const handleSelectMode = (nextMode: BfiModeId) => {
    setMode(nextMode);
    setCycles(BFI_MODE_LIMITS[nextMode].defaultCycles);
  };

  const handleTriggerRun = () => {
    const parsedGaps = gapListText
      .split(/[\s,;]+/)
      .map((s) => parseInt(s, 10))
      .filter((n) => !Number.isNaN(n) && n >= 50 && n <= 100000)
      .slice(0, 16);

    const parsedSeed = parseInt(seedHex.replace(/^0x/i, ''), 16);
    const maxCycles = BFI_MODE_LIMITS[mode].maxCycles;

    onRunTest({
      mode,
      baud: targetBaud,
      parity: targetParity,
      stop_bits: targetStopBits,
      slave: Math.max(1, Math.min(247, slaveId)),
      req_hex: reqHex.replace(/\s+/g, '') || defaultReadHex,
      health_hex: defaultReadHex,
      collide_hex: collideHex.replace(/\s+/g, '') || '01030000FFFF',
      split_at: Math.max(1, Math.min(12, splitAt)),
      gap_us_list: parsedGaps.length > 0 ? parsedGaps : timingBounds.suggestedGapsUs,
      delay_us: Math.max(20, Math.min(10000, delayUs)),
      break_us: Math.max(100, Math.min(50000, breakUs)),
      inter_frame_us: Math.max(0, Math.min(50000, interFrameUs)),
      short_ms: Math.max(20, Math.min(2000, shortMs)),
      timeout_ms: Math.max(20, Math.min(5000, timeoutMs)),
      cycles: Math.max(1, Math.min(maxCycles, cycles)),
      seed: Number.isNaN(parsedSeed) ? 0x5eed42a1 : parsedSeed >>> 0,
    });
  };

  const progressPct =
    progress && progress.total > 0
      ? Math.min(100, Math.round((progress.done / progress.total) * 100))
      : 0;

  const activeModeMeta = BFI_MODES.find((m) => m.id === mode) || BFI_MODES[0];

  const statusText = !isConnected
    ? 'Disconnected'
    : isRunning
      ? 'Running Hardware Test'
      : bfiInfo
        ? result && !result.ok
          ? 'Fault Detected'
          : 'Probe Ready'
        : 'Handshake Pending';

  const statusTone = !isConnected
    ? 'text-slate-500 dark:text-slate-400'
    : isRunning
      ? 'text-sky-600 dark:text-sky-400'
      : bfiInfo
        ? result && !result.ok
          ? 'text-rose-600 dark:text-rose-400'
          : 'text-emerald-600 dark:text-emerald-400'
        : 'text-amber-600 dark:text-amber-400';

  const chartGeometry = useMemo(() => {
    if (samples.length === 0) return null;
    const width = 680;
    const height = 190;
    const padL = 46;
    const padR = 16;
    const padT = 18;
    const padB = 26;
    const plotW = width - padL - padR;
    const plotH = height - padT - padB;

    const vals = samples.map((s) => s.turnaround_us);
    const minVal = Math.max(0, Math.min(...vals) * 0.85);
    const maxVal = Math.max(minVal + 50, Math.max(...vals) * 1.12);

    const pts = samples.map((s, i) => {
      const x =
        samples.length === 1
          ? padL + plotW / 2
          : padL + (i / (samples.length - 1)) * plotW;
      const norm = (s.turnaround_us - minVal) / (maxVal - minVal);
      const y = padT + plotH - norm * plotH;
      return { x, y, sample: s };
    });

    const polyline = pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
    return { width, height, padL, padR, padT, padB, plotW, plotH, minVal, maxVal, pts, polyline };
  }, [samples]);

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-white dark:bg-[#0B0F17]">
      {/* Top Telemetry Ribbon */}
      <div className="px-4 py-2 border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-[#0E131E] flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3 flex-wrap text-xs">
          <div className="flex items-center gap-1.5 font-semibold text-slate-900 dark:text-slate-100">
            <Cpu className="w-4 h-4 text-sky-600 dark:text-sky-400" />
            <span>BlackPill BFI-1 Hardware Bench</span>
          </div>
          <span aria-hidden="true" className="text-slate-300 dark:text-slate-700">·</span>
          <span className={`font-medium ${statusTone}`}>{statusText}</span>
          {bfiInfo && (
            <>
              <span aria-hidden="true" className="text-slate-300 dark:text-slate-700">·</span>
              <span className="font-mono text-[11px] text-slate-600 dark:text-slate-300 tabular-nums">
                {bfiInfo.board} / FW {bfiInfo.fw}
              </span>
            </>
          )}
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {isBfiSimulatorActive && (
            <div className="inline-flex items-center rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] p-0.5 text-[11px]">
              <span className="px-2 text-slate-500 dark:text-slate-400 font-medium">
                DUT Profile:
              </span>
              <button
                type="button"
                disabled={isRunning}
                onClick={() => onChangeSimSecurityProfile('unprotected')}
                className={`px-2 py-1 rounded font-medium cursor-pointer disabled:opacity-50 ${
                  simSecurityProfile === 'unprotected'
                    ? 'bg-rose-600 text-white'
                    : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                Unprotected
              </button>
              <button
                type="button"
                disabled={isRunning}
                onClick={() => onChangeSimSecurityProfile('hardened')}
                className={`px-2 py-1 rounded font-medium cursor-pointer disabled:opacity-50 ${
                  simSecurityProfile === 'hardened'
                    ? 'bg-emerald-600 text-white'
                    : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                Hardened
              </button>
            </div>
          )}

          {!isConnected ? (
            <button
              type="button"
              onClick={onConnectClick}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-700 text-white text-xs font-semibold cursor-pointer whitespace-nowrap"
            >
              <Plug className="w-3.5 h-3.5" />
              Connect Port
            </button>
          ) : (
            <>
              <button
                type="button"
                disabled={passiveMode || isProbing || isRunning}
                onClick={onProbeBoard}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap"
              >
                <Zap className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400" />
                {isProbing ? 'Probing...' : 'Detect BFI-1 Probe'}
              </button>

              <button
                type="button"
                disabled={passiveMode || isProbing || isRunning || !bfiInfo}
                onClick={onCheckPins}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap"
              >
                <Wrench className="w-3.5 h-3.5" />
                Check Pins
              </button>
            </>
          )}
        </div>
      </div>

      {/* Main Asymmetric Split Console */}
      <div className="flex-1 min-h-0 flex flex-col lg:flex-row">
        {/* Left Control & Parameter Column */}
        <aside className="w-full lg:w-[340px] shrink-0 border-b lg:border-b-0 lg:border-r border-slate-200 dark:border-slate-800 bg-slate-50/40 dark:bg-[#0D121D] overflow-y-auto p-4 space-y-4">
          {/* Stress Mode Selector */}
          <div className="space-y-1.5">
            <label className="block text-xs font-semibold text-slate-900 dark:text-slate-100">
              Hardware Stress Vector
            </label>
            <div className="grid grid-cols-1 gap-1">
              {BFI_MODES.map((item) => {
                const active = mode === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    disabled={isRunning}
                    onClick={() => handleSelectMode(item.id)}
                    className={`text-left px-3 py-2 rounded-lg border text-xs font-medium transition-colors cursor-pointer disabled:opacity-60 ${
                      active
                        ? 'border-sky-500/60 bg-sky-50/80 dark:bg-sky-950/40 text-sky-800 dark:text-sky-200'
                        : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-[#131A27] text-slate-700 dark:text-slate-300 hover:border-slate-300 dark:hover:border-slate-700'
                    }`}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>
            <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed pt-0.5">
              {activeModeMeta.summary}
            </p>
          </div>

          {/* RS-485 Target Bus Parameters */}
          <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                RS-485 Target Bus (USART2)
              </span>
              <span className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                T1.5 {timingBounds.t15Us} µs · T3.5 {timingBounds.t35Us} µs
              </span>
            </div>

            <div className="grid grid-cols-3 gap-2">
              <div className="col-span-1 space-y-1">
                <label className="block text-[11px] text-slate-600 dark:text-slate-400">Baud</label>
                <select
                  value={targetBaud}
                  disabled={isRunning}
                  onChange={(e) => setTargetBaud(Number(e.target.value))}
                  className="w-full rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-2 py-1.5 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100"
                >
                  {BUS_BAUD_OPTIONS.map((b) => (
                    <option key={b} value={b}>
                      {b}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-1">
                <label className="block text-[11px] text-slate-600 dark:text-slate-400">Parity</label>
                <select
                  value={targetParity}
                  disabled={isRunning}
                  onChange={(e) => setTargetParity(e.target.value as ParityType)}
                  className="w-full rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-2 py-1.5 text-xs text-slate-900 dark:text-slate-100"
                >
                  <option value="none">None</option>
                  <option value="even">Even</option>
                  <option value="odd">Odd</option>
                </select>
              </div>
              <div className="space-y-1">
                <label className="block text-[11px] text-slate-600 dark:text-slate-400">Stop</label>
                <select
                  value={targetStopBits}
                  disabled={isRunning}
                  onChange={(e) => setTargetStopBits(Number(e.target.value) as StopBitsType)}
                  className="w-full rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-2 py-1.5 text-xs font-mono text-slate-900 dark:text-slate-100"
                >
                  <option value={1}>1</option>
                  <option value={2}>2</option>
                </select>
              </div>
            </div>

            <div className="grid grid-cols-3 gap-2">
              <div className="space-y-1">
                <label className="block text-[11px] text-slate-600 dark:text-slate-400">Slave ID</label>
                <input
                  type="number"
                  min={1}
                  max={247}
                  value={slaveId}
                  disabled={isRunning}
                  onChange={(e) => setSlaveId(Number(e.target.value))}
                  className="w-full rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-2 py-1.5 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100"
                />
              </div>
              <div className="space-y-1">
                <label className="block text-[11px] text-slate-600 dark:text-slate-400">
                  Cycles <span className="font-mono text-[10px] text-slate-400">(/{BFI_MODE_LIMITS[mode].maxCycles.toLocaleString()})</span>
                </label>
                <input
                  type="number"
                  min={1}
                  max={BFI_MODE_LIMITS[mode].maxCycles}
                  value={cycles}
                  disabled={isRunning || mode === 'intra_frame_gap' || mode === 'uart_bit_faults' || mode === 'bus_short'}
                  onChange={(e) => setCycles(Number(e.target.value))}
                  className="w-full rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-2 py-1.5 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100 disabled:opacity-45"
                />
              </div>
              <div className="space-y-1">
                <label className="block text-[11px] text-slate-600 dark:text-slate-400">Timeout (ms)</label>
                <input
                  type="number"
                  min={20}
                  max={5000}
                  value={timeoutMs}
                  disabled={isRunning}
                  onChange={(e) => setTimeoutMs(Number(e.target.value))}
                  className="w-full rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-2 py-1.5 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100"
                />
              </div>
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between">
                <label className="text-[11px] text-slate-600 dark:text-slate-400">
                  Request Frame (Hex + CRC)
                </label>
                <button
                  type="button"
                  onClick={() => setReqHex(defaultReadHex)}
                  className="text-[11px] text-sky-600 dark:text-sky-400 hover:underline cursor-pointer"
                >
                  Use Active Map
                </button>
              </div>
              <input
                type="text"
                value={reqHex}
                disabled={isRunning}
                onChange={(e) => setReqHex(e.target.value)}
                className="w-full rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-2.5 py-1.5 text-xs font-mono text-slate-900 dark:text-slate-100"
              />
            </div>
          </div>

          {/* Mode-Specific Microsecond Controls */}
          {mode === 'intra_frame_gap' && (
            <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                  Intra-Frame Stall Sweep
                </span>
                <button
                  type="button"
                  onClick={applySuggestedGaps}
                  className="text-[11px] text-sky-600 dark:text-sky-400 hover:underline cursor-pointer"
                >
                  Auto-Scale to {targetBaud} bps
                </button>
              </div>
              <div className="space-y-1">
                <label className="block text-[11px] text-slate-600 dark:text-slate-400">
                  Split After Byte Index
                </label>
                <input
                  type="number"
                  min={1}
                  max={12}
                  value={splitAt}
                  disabled={isRunning}
                  onChange={(e) => setSplitAt(Number(e.target.value))}
                  className="w-full rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-2.5 py-1.5 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100"
                />
              </div>
              <div className="space-y-1">
                <label className="block text-[11px] text-slate-600 dark:text-slate-400">
                  Gap Sweep Values (µs, comma-separated)
                </label>
                <input
                  type="text"
                  value={gapListText}
                  disabled={isRunning}
                  onChange={(e) => setGapListText(e.target.value)}
                  className="w-full rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-2.5 py-1.5 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100"
                />
              </div>
            </div>
          )}

          {mode === 'turnaround_collide' && (
            <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-2.5">
              <div className="space-y-1">
                <label className="block text-[11px] text-slate-600 dark:text-slate-400">
                  Collision Delay After RX Start Bit (µs)
                </label>
                <input
                  type="number"
                  min={20}
                  max={10000}
                  value={delayUs}
                  disabled={isRunning}
                  onChange={(e) => setDelayUs(Number(e.target.value))}
                  className="w-full rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-2.5 py-1.5 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100"
                />
              </div>
              <div className="space-y-1">
                <label className="block text-[11px] text-slate-600 dark:text-slate-400">
                  Collision Payload (Hex)
                </label>
                <input
                  type="text"
                  value={collideHex}
                  disabled={isRunning}
                  onChange={(e) => setCollideHex(e.target.value)}
                  className="w-full rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-2.5 py-1.5 text-xs font-mono text-slate-900 dark:text-slate-100"
                />
              </div>
            </div>
          )}

          {mode === 'uart_bit_faults' && (
            <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-1">
              <label className="block text-[11px] text-slate-600 dark:text-slate-400">
                Hardware UART BREAK Pulse (µs)
              </label>
              <input
                type="number"
                min={100}
                max={50000}
                value={breakUs}
                disabled={isRunning}
                onChange={(e) => setBreakUs(Number(e.target.value))}
                className="w-full rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-2.5 py-1.5 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100"
              />
            </div>
          )}

          {(mode === 'line_saturation' || mode === 'fuzz_sweep' || mode === 'timing_profile') && (
            <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-2.5">
              <div className="space-y-1">
                <label className="block text-[11px] text-slate-600 dark:text-slate-400">
                  Inter-Frame Spacing (µs · 0 = minimum wire gap)
                </label>
                <input
                  type="number"
                  min={0}
                  max={50000}
                  value={interFrameUs}
                  disabled={isRunning}
                  onChange={(e) => setInterFrameUs(Number(e.target.value))}
                  className="w-full rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-2.5 py-1.5 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100"
                />
              </div>
              {mode === 'fuzz_sweep' && (
                <div className="space-y-1">
                  <label className="block text-[11px] text-slate-600 dark:text-slate-400">
                    PRNG Seed (Hex)
                  </label>
                  <input
                    type="text"
                    value={seedHex}
                    disabled={isRunning}
                    onChange={(e) => setSeedHex(e.target.value)}
                    className="w-full rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-2.5 py-1.5 text-xs font-mono text-slate-900 dark:text-slate-100"
                  />
                </div>
              )}
            </div>
          )}

          {mode === 'bus_short' && (
            <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-1">
              <label className="block text-[11px] text-slate-600 dark:text-slate-400">
                Short Fault Assertion Duration (ms)
              </label>
              <input
                type="number"
                min={20}
                max={2000}
                value={shortMs}
                disabled={isRunning}
                onChange={(e) => setShortMs(Number(e.target.value))}
                className="w-full rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-2.5 py-1.5 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100"
              />
            </div>
          )}

          {/* Primary Action */}
          <div className="pt-2">
            {isRunning ? (
              <button
                type="button"
                onClick={onAbortTest}
                className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold cursor-pointer"
              >
                <Square className="w-3.5 h-3.5 fill-current" />
                Abort Run
              </button>
            ) : (
              <button
                type="button"
                disabled={!isConnected || passiveMode || isProbing || !bfiInfo}
                onClick={handleTriggerRun}
                className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg bg-sky-600 hover:bg-sky-700 text-white text-xs font-semibold cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
              >
                <Play className="w-3.5 h-3.5" />
                Run Hardware Stress
              </button>
            )}
          </div>
        </aside>

        {/* Main Telemetry & Visualization Stage */}
        <div className="flex-1 min-w-0 flex flex-col overflow-y-auto p-4 space-y-4">
          {passiveMode && (
            <div className="rounded-lg border border-rose-500/35 bg-rose-50/70 dark:bg-rose-950/25 px-3.5 py-2.5 text-xs text-rose-800 dark:text-rose-200 flex items-center gap-2">
              <Lock className="w-4 h-4 shrink-0" />
              Disable Passive RS-485 Mode in the left sidebar to communicate with the BlackPill probe.
            </div>
          )}

          {!passiveMode && (
            <div className="rounded-lg border border-amber-500/30 bg-amber-50/60 dark:bg-amber-950/20 px-3.5 py-2 text-[11px] text-amber-800 dark:text-amber-300">
              Bench Use Only: The BlackPill probe generates physical-layer framing violations, UART breaks, and mid-reply collisions on USART2 (PA2/PA3/PA1). Verify isolated/bench wiring before starting.
            </div>
          )}

          {errorMessage && (
            <div className="rounded-lg border border-rose-500/40 bg-rose-50/70 dark:bg-rose-950/30 px-3.5 py-2.5 text-xs text-rose-700 dark:text-rose-300 font-medium">
              {errorMessage}
            </div>
          )}

          {/* Pin Check Result Strip */}
          {pinCheck && (
            <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-[#0E131E] px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="flex items-center gap-2 font-medium text-slate-800 dark:text-slate-100">
                {pinCheck.ok ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                ) : (
                  <XCircle className="w-4 h-4 text-rose-600 dark:text-rose-400" />
                )}
                <span>Hardware Pin Self-Check</span>
              </div>
              <div className="flex items-center gap-3 font-mono text-[11px] text-slate-600 dark:text-slate-300 tabular-nums">
                <span>PA3 RX Idle: {pinCheck.rx_idle_high ? 'HIGH (Nominal)' : 'LOW (Check Wiring)'}</span>
                <span aria-hidden="true">·</span>
                <span>PA1 DE Toggle: {pinCheck.de_toggle_ok ? 'OK' : 'FAIL'}</span>
                {pinCheck.cpu_mhz && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>DWT Clock: {pinCheck.cpu_mhz} MHz</span>
                  </>
                )}
              </div>
            </div>
          )}

          {/* Active Progress Strip */}
          {isRunning && progress && (
            <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-[#0E131E] p-3.5 space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-slate-800 dark:text-slate-100 inline-flex items-center gap-1.5">
                  <Activity className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400" />
                  Executing {activeModeMeta.label} on BlackPill...
                </span>
                <span className="font-mono tabular-nums text-slate-500 dark:text-slate-400">
                  {progress.done}/{progress.total} ({progressPct}%)
                </span>
              </div>
              <div className="h-2 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                <div
                  className="h-full bg-sky-600 transition-all duration-150"
                  style={{ width: `${progressPct}%` }}
                />
              </div>
            </div>
          )}

          {/* Onboarding / Pre-Handshake State */}
          {!bfiInfo && !isRunning && (
            <div className="rounded-lg border border-dashed border-slate-300 dark:border-slate-800 p-8 text-center space-y-2.5">
              <div className="text-sm font-semibold text-slate-800 dark:text-slate-100">
                Connect &amp; Detect Your STM32F411 BlackPill Probe
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400 max-w-xl mx-auto leading-relaxed">
                Flash the Zephyr project in <span className="font-mono">firmware/</span> via USB DFU (<span className="font-mono">BOOT0</span> + <span className="font-mono">NRST</span>), connect the BlackPill USB-C port (or choose the virtual BlackPill simulator in dev mode), and click <span className="font-medium text-slate-700 dark:text-slate-200">Detect BFI-1 Probe</span>.
              </p>
              <div className="pt-1 flex items-center justify-center gap-4 text-[11px] font-mono text-slate-500 dark:text-slate-400">
                <span>PA2 → DI</span>
                <span>·</span>
                <span>PA3 → RO</span>
                <span>·</span>
                <span>PA1 → DE/RE</span>
                <span>·</span>
                <span>PA11/PA12 → USB-C</span>
              </div>
            </div>
          )}

          {/* Live Results & Telemetry */}
          {result && (
            <div className="space-y-4">
              {/* Verdict Header */}
              <div
                className={`rounded-lg border px-4 py-3 flex flex-wrap items-center justify-between gap-3 ${
                  result.ok
                    ? 'border-emerald-500/35 bg-emerald-50/70 dark:bg-emerald-950/30 text-emerald-900 dark:text-emerald-200'
                    : 'border-rose-500/35 bg-rose-50/70 dark:bg-rose-950/30 text-rose-900 dark:text-rose-200'
                }`}
              >
                <div className="flex items-center gap-2.5">
                  {result.ok ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                  ) : (
                    <AlertTriangle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0" />
                  )}
                  <div className="text-xs font-semibold">
                    {result.mode.replace(/_/g, ' ').toUpperCase()} —{' '}
                    {result.aborted
                      ? 'Aborted'
                      : result.ok
                        ? 'Target Nominal & Recovered'
                        : 'Target Fault / Non-Recovery Detected'}
                  </div>
                </div>
                <div className="text-[11px] font-mono tabular-nums opacity-90">
                  Post-Test Health: {result.post_health_ok ? 'PASS' : 'FAIL'}
                  {result.post_latency_us ? ` (${result.post_latency_us} µs)` : ''}
                </div>
              </div>

              {/* KPI Grid by Mode */}
              {result.mode === 'timing_profile' && (
                <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
                  {[
                    ['Min Turnaround', result.min_turnaround_us ?? 0, 'µs'],
                    ['Avg Turnaround', result.avg_turnaround_us ?? 0, 'µs'],
                    ['p95 Turnaround', result.p95_turnaround_us ?? 0, 'µs'],
                    ['Max / Jitter', `${result.max_turnaround_us ?? 0} / ${result.jitter_us ?? 0}`, 'µs'],
                    ['Valid Replies', `${result.ok_count ?? 0}/${result.cycles ?? 0}`, 'frames'],
                  ].map(([label, val, unit]) => (
                    <div
                      key={String(label)}
                      className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-[#0E131E] p-3"
                    >
                      <div className="text-[11px] uppercase tracking-wider text-slate-500 dark:text-slate-400 font-mono">
                        {label}
                      </div>
                      <div className="mt-1 flex items-baseline">
                        <span className="text-xl font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100">
                          {val}
                        </span>
                        <span className="text-[11px] uppercase font-mono text-slate-400 ml-1">
                          {unit}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {result.mode === 'intra_frame_gap' && result.steps && (
                <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-[#0E131E] p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-semibold text-slate-900 dark:text-slate-100">
                      1.5T / 3.5T Inter-Character Stall Response (Split at Byte {result.split_at})
                    </span>
                    <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                      Spec T3.5 = {result.t35_us} µs · Accepted &gt; T3.5: {result.accepted_over_t35}
                    </span>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse text-xs font-mono tabular-nums">
                      <thead>
                        <tr className="border-b border-slate-200 dark:border-slate-800 text-[11px] text-slate-500 dark:text-slate-400">
                          <th className="py-1.5 pr-4">Injected Stall</th>
                          <th className="py-1.5 pr-4">Spec Zone</th>
                          <th className="py-1.5 pr-4">DUT Outcome</th>
                          <th className="py-1.5 pr-4">RX Length</th>
                          <th className="py-1.5">Turnaround</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200/60 dark:divide-slate-800/60">
                        {result.steps.map((step, i) => {
                          const overT35 = step.gap_us > (result.t35_us || 1750);
                          const isSpecWarning = overT35 && step.outcome === 'accepted';
                          return (
                            <tr key={`${step.gap_us}-${i}`}>
                              <td className="py-2 pr-4 font-semibold text-slate-900 dark:text-slate-100">
                                {step.gap_us} µs
                              </td>
                              <td className="py-2 pr-4 text-slate-500 dark:text-slate-400">
                                {overT35 ? '> T3.5 (Must Reject)' : '≤ T3.5 (Boundary)'}
                              </td>
                              <td
                                className={`py-2 pr-4 font-semibold ${
                                  isSpecWarning
                                    ? 'text-amber-600 dark:text-amber-400'
                                    : step.outcome === 'ignored'
                                      ? 'text-emerald-600 dark:text-emerald-400'
                                      : 'text-sky-600 dark:text-sky-400'
                                }`}
                              >
                                {step.outcome.toUpperCase()}
                                {isSpecWarning ? ' (Lenient timer)' : ''}
                              </td>
                              <td className="py-2 pr-4 text-slate-600 dark:text-slate-300">
                                {step.rx_len} B
                              </td>
                              <td className="py-2 text-slate-600 dark:text-slate-300">
                                {step.turnaround_us > 0 ? `${step.turnaround_us} µs` : '—'}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {result.mode === 'uart_bit_faults' && result.vectors && (
                <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-[#0E131E] p-4 space-y-2.5">
                  <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                    UART Bit-Level &amp; Framing Fault Matrix (BREAK = {result.break_us} µs)
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                    {result.vectors.map((vec) => (
                      <div
                        key={vec.name}
                        className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#131A27] p-3 flex items-center justify-between gap-2"
                      >
                        <div>
                          <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                            {vec.name}
                          </div>
                          <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400 mt-0.5">
                            Fault Ignored: {vec.fault_ignored ? 'Yes' : 'No'} · Recovery:{' '}
                            {vec.recovery_us > 0 ? `${vec.recovery_us} µs` : 'Timeout'}
                          </div>
                        </div>
                        <span
                          className={`text-xs font-mono font-semibold ${
                            vec.recovered
                              ? 'text-emerald-600 dark:text-emerald-400'
                              : 'text-rose-600 dark:text-rose-400'
                          }`}
                        >
                          {vec.recovered ? 'RECOVERED' : 'LOCKUP'}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {(result.mode === 'turnaround_collide' ||
                result.mode === 'line_saturation' ||
                result.mode === 'fuzz_sweep' ||
                result.mode === 'bus_short') && (
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                  {result.mode === 'turnaround_collide' && (
                    <>
                      <StatCard label="Collision Delay" value={result.delay_us ?? 0} unit="µs" />
                      <StatCard label="Start Bits Caught" value={`${result.edges_caught ?? 0}/${result.cycles ?? 0}`} unit="edges" />
                      <StatCard label="Min/Max Slave TA" value={`${result.min_turnaround_us ?? 0}/${result.max_turnaround_us ?? 0}`} unit="µs" />
                      <StatCard label="Post Recovery" value={result.post_health_ok ? 'PASS' : 'FAIL'} unit={result.post_latency_us ? `${result.post_latency_us}µs` : ''} />
                    </>
                  )}
                  {result.mode === 'line_saturation' && (
                    <>
                      <StatCard label="Frames Streamed" value={result.frames_sent ?? 0} unit="frames" />
                      <StatCard label="Wire Elapsed" value={result.elapsed_ms ?? 0} unit="ms" />
                      <StatCard label="Inter-Frame Gap" value={result.inter_frame_us ?? 0} unit="µs" />
                      <StatCard label="Post Recovery" value={result.post_health_ok ? 'PASS' : 'FAIL'} unit={result.post_latency_us ? `${result.post_latency_us}µs` : ''} />
                    </>
                  )}
                  {result.mode === 'fuzz_sweep' && (
                    <>
                      <StatCard label="Mutated Frames" value={result.frames_sent ?? 0} unit="frames" />
                      <StatCard label="Checkpoint Fails" value={result.checkpoint_fails ?? 0} unit="fails" />
                      <StatCard label="PRNG Seed" value={`0x${(result.seed ?? 0).toString(16).toUpperCase()}`} unit="" />
                      <StatCard label="Post Recovery" value={result.post_health_ok ? 'PASS' : 'FAIL'} unit={result.post_latency_us ? `${result.post_latency_us}µs` : ''} />
                    </>
                  )}
                  {result.mode === 'bus_short' && (
                    <>
                      <StatCard label="Short Duration" value={result.short_ms ?? 0} unit="ms" />
                      <StatCard label="Pre-Short" value={result.pre_health_ok ? 'PASS' : 'FAIL'} unit={result.pre_latency_us ? `${result.pre_latency_us}µs` : ''} />
                      <StatCard label="Post-Short" value={result.post_health_ok ? 'PASS' : 'FAIL'} unit={result.post_latency_us ? `${result.post_latency_us}µs` : ''} />
                      <StatCard label="Fault Pin" value="PB0" unit="GPIO" />
                    </>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Turnaround Latency SVG Chart (for timing_profile samples) */}
          {chartGeometry && (
            <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/40 dark:bg-[#0E131E] p-4 space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-semibold text-slate-900 dark:text-slate-100">
                  DE-Drop to RX Start-Bit Turnaround Profile (µs)
                </span>
                {hoverSampleIdx !== null && chartGeometry.pts[hoverSampleIdx] ? (
                  <span className="font-mono text-[11px] tabular-nums text-sky-600 dark:text-sky-400">
                    Cycle #{chartGeometry.pts[hoverSampleIdx].sample.idx} ·{' '}
                    {chartGeometry.pts[hoverSampleIdx].sample.turnaround_us} µs ·{' '}
                    {chartGeometry.pts[hoverSampleIdx].sample.status.toUpperCase()}
                  </span>
                ) : (
                  <span className="font-mono text-[11px] text-slate-400">
                    Hover curve to inspect per-cycle microsecond samples
                  </span>
                )}
              </div>

              <svg
                viewBox={`0 0 ${chartGeometry.width} ${chartGeometry.height}`}
                className="w-full h-44 cursor-crosshair select-none"
                onMouseLeave={() => setHoverSampleIdx(null)}
              >
                {/* Y-axis min / mid / max hairlines */}
                {[0, 0.5, 1].map((frac) => {
                  const y = chartGeometry.padT + frac * chartGeometry.plotH;
                  const val = Math.round(
                    chartGeometry.maxVal - frac * (chartGeometry.maxVal - chartGeometry.minVal)
                  );
                  return (
                    <g key={frac}>
                      <line
                        x1={chartGeometry.padL}
                        x2={chartGeometry.width - chartGeometry.padR}
                        y1={y}
                        y2={y}
                        className="stroke-slate-200 dark:stroke-slate-800"
                        strokeWidth={1}
                      />
                      <text
                        x={chartGeometry.padL - 6}
                        y={y + 3}
                        textAnchor="end"
                        className="fill-slate-400 text-[10px] font-mono tabular-nums"
                      >
                        {val}
                      </text>
                    </g>
                  );
                })}

                <polyline
                  fill="none"
                  className="stroke-sky-500"
                  strokeWidth={2}
                  points={chartGeometry.polyline}
                />

                {chartGeometry.pts.map((pt, i) => (
                  <g key={pt.sample.idx}>
                    <circle
                      cx={pt.x}
                      cy={pt.y}
                      r={hoverSampleIdx === i ? 4.5 : 2.5}
                      className={
                        hoverSampleIdx === i
                          ? 'fill-sky-400 stroke-white dark:stroke-slate-900'
                          : 'fill-sky-600 dark:fill-sky-400'
                      }
                    />
                    <rect
                      x={pt.x - 10}
                      y={chartGeometry.padT}
                      width={20}
                      height={chartGeometry.plotH}
                      fill="transparent"
                      onMouseEnter={() => setHoverSampleIdx(i)}
                    />
                  </g>
                ))}
              </svg>
            </div>
          )}

          {/* Raw BFI/1.0 JSON Stream Log */}
          <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/40 dark:bg-[#0E131E] overflow-hidden">
            <button
              type="button"
              onClick={() => setRawDrawerOpen((o) => !o)}
              className="w-full px-3.5 py-2 flex items-center justify-between text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-100/70 dark:hover:bg-slate-800/40 cursor-pointer"
            >
              <span className="inline-flex items-center gap-1.5">
                <Terminal className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400" />
                Raw BFI/1.0 NDJSON Stream ({rawLines.length} lines)
              </span>
              <span className="text-[11px] font-mono text-slate-400">
                {rawDrawerOpen ? 'Hide' : 'Show'}
              </span>
            </button>
            {rawDrawerOpen && (
              <div className="border-t border-slate-200 dark:border-slate-800 max-h-48 overflow-y-auto p-3 font-mono text-[11px] space-y-1 bg-white dark:bg-[#0B0F17] text-slate-600 dark:text-slate-300">
                {rawLines.length === 0 ? (
                  <div className="text-slate-400">No BFI/1.0 events captured yet.</div>
                ) : (
                  rawLines.map((line, idx) => (
                    <div key={idx} className="break-all">
                      {line}
                    </div>
                  ))
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function StatCard({
  label,
  value,
  unit,
}: {
  label: string;
  value: string | number;
  unit: string;
}) {
  return (
    <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-[#0E131E] p-3">
      <div className="text-[11px] uppercase tracking-wider text-slate-500 dark:text-slate-400 font-mono">
        {label}
      </div>
      <div className="mt-1 flex items-baseline">
        <span className="text-xl font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100">
          {value}
        </span>
        {unit && (
          <span className="text-[11px] uppercase font-mono text-slate-400 ml-1">{unit}</span>
        )}
      </div>
    </div>
  );
}
