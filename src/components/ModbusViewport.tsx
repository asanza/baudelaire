import { Fragment, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Cpu,
  Download,
  Lock,
  Pause,
  Play,
  RefreshCw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Terminal,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type {
  BfiAuditIntensity,
  BfiHelloResponse,
  BfiPinCheckResult,
  BfiProgressEvent,
  BfiRunRequest,
  BfiRunResult,
  BfiSampleEvent,
} from '../types/bfi';
import type {
  ModbusEntryLiveValue,
  ModbusPollStats,
  ModbusRegisterEntry,
  ModbusRegisterMap,
  ModbusWireLogEntry,
} from '../types/modbus';
import type { Iec62443AuditReport, SimulatorSecurityProfile } from '../types/modbusSecurity';
import type { SerialPortConfig } from '../types/serial';
import {
  formatModbusAddressHex,
  planModbusPollBatches,
  validateModbusMapJson,
} from '../utils/modbusEngine';
import { triggerFileDownload } from '../utils/serialProtocol';
import { HardwareBenchView } from './HardwareBenchView';
import {
  type AuditProgressState,
  ModbusSecurityAuditView,
} from './ModbusSecurityAuditView';

interface ModbusViewportProps {
  maps: ModbusRegisterMap[];
  activeMap: ModbusRegisterMap;
  liveValues: Record<string, ModbusEntryLiveValue>;
  pollStats: ModbusPollStats;
  wireLogs: ModbusWireLogEntry[];
  isPolling: boolean;
  isConnected: boolean;
  passiveMode: boolean;
  writeBusyEntryId: string | null;
  writeNotice: { ok: boolean; message: string } | null;
  onSelectMap: (mapId: string) => void;
  onImportMap: (map: ModbusRegisterMap) => void;
  onUpdatePollInterval: (intervalMs: number) => void;
  onOpenConfig: () => void;
  onTogglePolling: () => void;
  onPollOnce: () => void;
  onClearWireLogs: () => void;
  onWriteCoil: (entry: ModbusRegisterEntry, value: boolean) => void;
  onWriteRegister: (entry: ModbusRegisterEntry, rawInput: string) => void;
  onConnectClick: () => void;
  serialConfig: Pick<SerialPortConfig, 'baudRate' | 'dataBits' | 'parity' | 'stopBits'>;
  auditRunning: boolean;
  auditProgress: AuditProgressState | null;
  auditReport: Iec62443AuditReport | null;
  auditError: string | null;
  isModbusSimulatorActive: boolean;
  isBfiSimulatorActive: boolean;
  simSecurityProfile: SimulatorSecurityProfile;
  onChangeSimSecurityProfile: (profile: SimulatorSecurityProfile) => void;
  bfiIntensity: BfiAuditIntensity;
  onChangeBfiIntensity: (intensity: BfiAuditIntensity) => void;
  onRunAudit: () => void;
  onAbortAudit: () => void;
  bfiInfo: BfiHelloResponse | null;
  bfiPinCheck: BfiPinCheckResult | null;
  bfiProbing: boolean;
  bfiRunning: boolean;
  bfiProgress: BfiProgressEvent | null;
  bfiSamples: BfiSampleEvent[];
  bfiResult: BfiRunResult | null;
  bfiRawLines: string[];
  bfiError: string | null;
  onProbeBfi: () => void;
  onCheckBfiPins: () => void;
  onRunBfiTest: (req: BfiRunRequest) => void;
  onAbortBfiTest: () => void;
}

const TABLE_LABELS: Record<ModbusRegisterEntry['table'], string> = {
  holding: 'HOLDING',
  input: 'INPUT',
  coil: 'COIL',
  discrete: 'DISC',
};

const SEVERITY_TEXT_STYLES: Record<ModbusEntryLiveValue['severity'], string> = {
  normal: 'text-slate-900 dark:text-slate-100',
  ok: 'text-emerald-600 dark:text-emerald-400',
  warn: 'text-amber-600 dark:text-amber-400',
  fault: 'text-rose-600 dark:text-rose-400',
};

export function ModbusViewport({
  maps,
  activeMap,
  liveValues,
  pollStats,
  wireLogs,
  isPolling,
  isConnected,
  passiveMode,
  writeBusyEntryId,
  writeNotice,
  onSelectMap,
  onImportMap,
  onUpdatePollInterval,
  onOpenConfig,
  onTogglePolling,
  onPollOnce,
  onClearWireLogs,
  onWriteCoil,
  onWriteRegister,
  onConnectClick,
  serialConfig,
  auditRunning,
  auditProgress,
  auditReport,
  auditError,
  isModbusSimulatorActive,
  isBfiSimulatorActive,
  simSecurityProfile,
  onChangeSimSecurityProfile,
  bfiIntensity,
  onChangeBfiIntensity,
  onRunAudit,
  onAbortAudit,
  bfiInfo,
  bfiPinCheck,
  bfiProbing,
  bfiRunning,
  bfiProgress,
  bfiSamples,
  bfiResult,
  bfiRawLines,
  bfiError,
  onProbeBfi,
  onCheckBfiPins,
  onRunBfiTest,
  onAbortBfiTest,
}: ModbusViewportProps) {
  const [subView, setSubView] = useState<'monitor' | 'audit' | 'hardware'>('monitor');
  const [tableFilter, setTableFilter] = useState<'all' | 'registers' | 'coils' | 'rw'>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [expandedEntryIds, setExpandedEntryIds] = useState<Record<string, boolean>>({});
  const [writeInputs, setWriteInputs] = useState<Record<string, string>>({});
  const [importError, setImportError] = useState<string | null>(null);
  const [wireLogOpen, setWireLogOpen] = useState(false);
  const [wireLogFilter, setWireLogFilter] = useState<
    'all' | 'errors' | 'timeout' | 'crc_error' | 'exception'
  >('all');
  const [wireLogPaused, setWireLogPaused] = useState(false);
  const [pausedSnapshot, setPausedSnapshot] = useState<ModbusWireLogEntry[] | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const batches = useMemo(() => planModbusPollBatches(activeMap), [activeMap]);

  const filteredEntries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return activeMap.entries.filter((entry) => {
      if (tableFilter === 'registers' && entry.table !== 'holding' && entry.table !== 'input') {
        return false;
      }
      if (tableFilter === 'coils' && entry.table !== 'coil' && entry.table !== 'discrete') {
        return false;
      }
      if (tableFilter === 'rw' && entry.access !== 'rw') {
        return false;
      }
      if (!q) return true;
      const hexAddr = formatModbusAddressHex(entry.address).toLowerCase();
      const live = liveValues[entry.id];
      return (
        hexAddr.includes(q) ||
        String(entry.address).includes(q) ||
        entry.meaning.toLowerCase().includes(q) ||
        (entry.group?.toLowerCase().includes(q) ?? false) ||
        (live?.displayValue.toLowerCase().includes(q) ?? false)
      );
    });
  }, [activeMap.entries, tableFilter, searchQuery, liveValues]);

  const handleImportJsonFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setImportError(null);
    const reader = new FileReader();
    reader.onload = () => {
      const check = validateModbusMapJson(String(reader.result ?? ''));
      if (!check.valid || !check.map) {
        setImportError(check.error || 'Invalid Modbus register map JSON file.');
      } else {
        onImportMap({ ...check.map, id: `modbus-${Date.now()}` });
      }
    };
    reader.readAsText(file);
    e.target.value = '';
  };

  const toggleExpand = (entryId: string) => {
    setExpandedEntryIds((prev) => ({ ...prev, [entryId]: !prev[entryId] }));
  };

  const totalErrors =
    pollStats.timeoutCount + pollStats.crcErrorCount + pollStats.exceptionCount;

  const activeWireLogs = wireLogPaused && pausedSnapshot ? pausedSnapshot : wireLogs;

  const wireLogCounts = useMemo(() => {
    let errors = 0;
    let timeout = 0;
    let crc = 0;
    let exception = 0;
    for (const item of activeWireLogs) {
      if (item.status !== 'ok') errors += 1;
      if (item.status === 'timeout') timeout += 1;
      else if (item.status === 'crc_error') crc += 1;
      else if (item.status === 'exception') exception += 1;
    }
    return { all: activeWireLogs.length, errors, timeout, crc, exception };
  }, [activeWireLogs]);

  const filteredWireLogs = useMemo(() => {
    if (wireLogFilter === 'all') return activeWireLogs;
    if (wireLogFilter === 'errors') return activeWireLogs.filter((l) => l.status !== 'ok');
    return activeWireLogs.filter((l) => l.status === wireLogFilter);
  }, [activeWireLogs, wireLogFilter]);

  const formatLogTimestamp = (ts: number) => {
    const d = new Date(ts);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    const ms = String(d.getMilliseconds()).padStart(3, '0');
    return `${hh}:${mm}:${ss}.${ms}`;
  };

  const handleOpenErrorLog = () => {
    if (wireLogOpen && wireLogFilter === 'errors') {
      setWireLogOpen(false);
    } else {
      setWireLogFilter('errors');
      setWireLogOpen(true);
    }
  };

  const handleToggleWireLogPause = () => {
    if (wireLogPaused) {
      setWireLogPaused(false);
      setPausedSnapshot(null);
    } else {
      setPausedSnapshot(wireLogs);
      setWireLogPaused(true);
    }
  };

  const handleClearLogs = () => {
    setPausedSnapshot([]);
    onClearWireLogs();
  };

  const handleExportWireLogs = () => {
    const lines = filteredWireLogs.map((item) => {
      const ts = formatLogTimestamp(item.timestamp);
      const fcHex = `0x${item.fc.toString(16).toUpperCase().padStart(2, '0')}`;
      return [
        `[${ts}] [${item.status.toUpperCase()}] ${item.kind.toUpperCase()} Slave=${item.slaveId} FC=${fcHex} | ${item.targetLabel} | ${item.statusDetail} | ${item.latencyMs}ms`,
        `  TX: ${item.txHex || '(none)'}`,
        `  RX: ${item.rxHex || '(0 B received)'}`,
      ].join('\n');
    });
    const header = `Baudelaire Modbus RTU Wire Log — ${activeMap.name} (Slave ${activeMap.slaveId})\nFilter: ${wireLogFilter} | Entries: ${filteredWireLogs.length}\nStats: OK=${pollStats.okCount} Timeout=${pollStats.timeoutCount} CRC=${pollStats.crcErrorCount} Exception=${pollStats.exceptionCount}\n${'='.repeat(72)}\n`;
    triggerFileDownload(
      `${header}${lines.join('\n\n')}\n`,
      `modbus-wire-log-${Date.now()}.txt`,
      'text/plain;charset=utf-8'
    );
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-white dark:bg-[#0B0F17]">
      {/* Modbus Control Header */}
      <div className="no-print px-4 py-2.5 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0B0F17] flex flex-wrap items-center justify-between gap-3">
        {/* Left: Sub-View Switcher + Map Selection + JSON Upload + Config */}
        <div className="flex items-center gap-2 flex-wrap">
          <div className="inline-flex items-center rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-100/80 dark:bg-[#131A27] p-0.5 text-xs">
            <button
              type="button"
              onClick={() => setSubView('monitor')}
              className={`px-2.5 py-1 rounded-md font-medium transition-colors cursor-pointer ${
                subView === 'monitor'
                  ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-xs'
                  : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
              }`}
            >
              Live Monitor
            </button>
            <button
              type="button"
              onClick={() => setSubView('audit')}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md font-medium transition-colors cursor-pointer whitespace-nowrap ${
                subView === 'audit'
                  ? 'bg-white dark:bg-slate-800 text-sky-700 dark:text-sky-300 shadow-xs'
                  : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
              }`}
            >
              <ShieldCheck className="w-3.5 h-3.5" />
              IEC 62443-4-2 SL-1 Audit
            </button>
            <button
              type="button"
              onClick={() => setSubView('hardware')}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md font-medium transition-colors cursor-pointer whitespace-nowrap ${
                subView === 'hardware'
                  ? 'bg-white dark:bg-slate-800 text-sky-700 dark:text-sky-300 shadow-xs'
                  : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
              }`}
            >
              <Cpu className="w-3.5 h-3.5" />
              Hardware Bench (BFI-1)
            </button>
          </div>

          <select
            value={activeMap.id}
            onChange={(e) => onSelectMap(e.target.value)}
            aria-label="Modbus register map"
            className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#131A27] px-2.5 py-1.5 text-xs font-medium text-slate-800 dark:text-slate-100 max-w-[240px]"
          >
            {maps.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>

          <input
            ref={fileInputRef}
            type="file"
            accept=".json,application/json"
            onChange={handleImportJsonFile}
            className="hidden"
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#131A27] text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap"
          >
            <Upload className="w-3.5 h-3.5" />
            Upload JSON
          </button>

          <button
            type="button"
            onClick={onOpenConfig}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#131A27] text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap"
          >
            <SlidersHorizontal className="w-3.5 h-3.5" />
            Edit Map
          </button>

          <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums hidden xl:inline px-1">
            Slave {activeMap.slaveId} · {activeMap.entries.length} pts ({batches.length} batches)
          </div>
        </div>

        {/* Right: Poll Controls + Health Counters (shown in Live Monitor sub-view) */}
        {subView === 'monitor' && (
          <div className="flex items-center gap-2 flex-wrap">
            <div className="flex items-center gap-2 text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400 mr-1">
              <span className="text-emerald-600 dark:text-emerald-400">OK {pollStats.okCount}</span>
              <span>·</span>
              <button
                type="button"
                onClick={handleOpenErrorLog}
                title={`Timeouts: ${pollStats.timeoutCount} · CRC errors: ${pollStats.crcErrorCount} · Exceptions: ${pollStats.exceptionCount} — Click to inspect errors`}
                className={`cursor-pointer rounded px-1 py-0.5 transition-colors ${
                  totalErrors > 0
                    ? 'text-rose-600 dark:text-rose-400 font-semibold hover:bg-rose-50 dark:hover:bg-rose-950/40'
                    : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
              >
                Err {totalErrors}
              </button>
              {pollStats.lastLatencyMs !== null && (
                <>
                  <span>·</span>
                  <span>{pollStats.lastLatencyMs}ms</span>
                </>
              )}
              <button
                type="button"
                onClick={() => setWireLogOpen((o) => !o)}
                title="Toggle raw Modbus TX/RX wire log"
                className={`ml-1 inline-flex items-center gap-1 px-2 py-1 rounded-md border font-sans text-[11px] font-medium transition-colors cursor-pointer ${
                  wireLogOpen
                    ? 'border-sky-500/50 bg-sky-50 dark:bg-sky-950/40 text-sky-700 dark:text-sky-300'
                    : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-[#131A27] text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
              >
                <Terminal className="w-3 h-3" />
                Wire Log
              </button>
            </div>

            {passiveMode ? (
              <div className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-amber-500/40 bg-amber-50/70 dark:bg-amber-950/30 text-amber-800 dark:text-amber-300 text-xs font-medium">
                <Lock className="w-3.5 h-3.5" />
                Passive Bus Sniffing
              </div>
            ) : (
              <>
                <select
                  value={activeMap.pollIntervalMs}
                  onChange={(e) => onUpdatePollInterval(Number(e.target.value))}
                  aria-label="Poll interval"
                  className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#131A27] px-2 py-1.5 text-xs font-mono text-slate-700 dark:text-slate-200"
                >
                  {Array.from(
                    new Set([20, 50, 100, 150, 250, 500, 750, 1000, 2000, 5000, activeMap.pollIntervalMs])
                  )
                    .sort((a, b) => a - b)
                    .map((ms) => (
                      <option key={ms} value={ms}>
                        {ms} ms
                      </option>
                    ))}
                </select>

                <button
                  type="button"
                  onClick={onPollOnce}
                  disabled={!isConnected || auditRunning}
                  title="Poll all batches once"
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#131A27] text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  Poll Once
                </button>

                <button
                  type="button"
                  onClick={onTogglePolling}
                  disabled={!isConnected || auditRunning}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
                    isPolling
                      ? 'bg-amber-600 hover:bg-amber-700 text-white'
                      : 'bg-sky-600 hover:bg-sky-700 text-white'
                  }`}
                >
                  {isPolling ? (
                    <>
                      <Pause className="w-3.5 h-3.5" />
                      Pause Poll
                    </>
                  ) : (
                    <>
                      <Play className="w-3.5 h-3.5" />
                      Start Poll
                    </>
                  )}
                </button>
              </>
            )}
          </div>
        )}
      </div>

      {subView === 'hardware' ? (
        <HardwareBenchView
          activeMap={activeMap}
          serialConfig={serialConfig}
          isConnected={isConnected}
          passiveMode={passiveMode}
          isBfiSimulatorActive={isBfiSimulatorActive}
          simSecurityProfile={simSecurityProfile}
          onChangeSimSecurityProfile={onChangeSimSecurityProfile}
          bfiInfo={bfiInfo}
          pinCheck={bfiPinCheck}
          isProbing={bfiProbing}
          isRunning={bfiRunning}
          progress={bfiProgress}
          samples={bfiSamples}
          result={bfiResult}
          rawLines={bfiRawLines}
          errorMessage={bfiError}
          onProbeBoard={onProbeBfi}
          onCheckPins={onCheckBfiPins}
          onRunTest={onRunBfiTest}
          onAbortTest={onAbortBfiTest}
          onConnectClick={onConnectClick}
        />
      ) : subView === 'audit' ? (
        <ModbusSecurityAuditView
          activeMap={activeMap}
          serialConfig={serialConfig}
          isConnected={isConnected}
          passiveMode={passiveMode}
          isRunning={auditRunning}
          progress={auditProgress}
          report={auditReport}
          errorMessage={auditError}
          isModbusSimulatorActive={isModbusSimulatorActive || isBfiSimulatorActive}
          bfiInfo={bfiInfo}
          bfiIntensity={bfiIntensity}
          onChangeBfiIntensity={onChangeBfiIntensity}
          simSecurityProfile={simSecurityProfile}
          onChangeSimSecurityProfile={onChangeSimSecurityProfile}
          onRunAudit={onRunAudit}
          onAbortAudit={onAbortAudit}
          onConnectClick={onConnectClick}
        />
      ) : (
        <>

      {/* Filter + Notice Sub-bar */}
      <div className="px-4 py-1.5 border-b border-slate-200 dark:border-slate-800/80 bg-slate-50/50 dark:bg-[#0E131E] flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1">
          {(
            [
              ['all', 'All Points'],
              ['registers', 'Registers (FC03/04)'],
              ['coils', 'Coils (FC01/02)'],
              ['rw', 'Writable (RW)'],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setTableFilter(key)}
              className={`px-2.5 py-1 rounded text-[11px] font-medium transition-colors cursor-pointer ${
                tableFilter === key
                  ? 'bg-slate-900 dark:bg-slate-800 text-white'
                  : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-3">
          {importError && (
            <span className="text-[11px] text-rose-600 dark:text-rose-400 flex items-center gap-1">
              <AlertTriangle className="w-3.5 h-3.5" />
              {importError}
            </span>
          )}
          {writeNotice && (
            <span
              className={`text-[11px] font-medium ${
                writeNotice.ok
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : 'text-rose-600 dark:text-rose-400'
              }`}
            >
              {writeNotice.message}
            </span>
          )}
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Filter address, meaning, enum..."
              className="w-52 pl-8 pr-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#131A27] text-xs text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-sky-500/40"
            />
          </div>
        </div>
      </div>

      {/* Main Register & Coil Map Table */}
      <div className="flex-1 min-h-0 overflow-y-auto">
        {!isConnected && Object.keys(liveValues).length === 0 && (
          <div className="mx-4 mt-4 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-[#0E131E] px-4 py-3 flex items-center justify-between gap-4">
            <div className="text-xs text-slate-600 dark:text-slate-300">
              Connect to a Modbus RTU target (or select the{' '}
              <span className="font-mono font-semibold">3-Phase Power Monitor</span> simulator in
              dev mode) and click <span className="font-semibold">Start Poll</span> to stream live
              values.
            </div>
            <button
              type="button"
              onClick={onConnectClick}
              className="px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-700 text-white text-xs font-semibold whitespace-nowrap shrink-0 cursor-pointer"
            >
              Connect Port
            </button>
          </div>
        )}

        <table className="w-full text-left border-collapse">
          <thead className="sticky top-0 z-10 bg-slate-50 dark:bg-[#0E131E] border-b border-slate-200 dark:border-slate-800 text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
            <tr>
              <th className="py-2.5 px-4 w-24">Addr</th>
              <th className="py-2.5 px-2 w-20">Table</th>
              <th className="py-2.5 px-3">Meaning</th>
              <th className="py-2.5 px-3 w-28">Format</th>
              <th className="py-2.5 px-3 w-28">Raw</th>
              <th className="py-2.5 px-3">Decoded Value</th>
              <th className="py-2.5 px-4 w-48 text-right">Write</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70 text-xs">
            {filteredEntries.map((entry) => {
              const live = liveValues[entry.id];
              const hasBits =
                (entry.format === 'bitfield' || entry.format === 'bool_array') &&
                ((entry.bitLabels?.length ?? 0) > 0 || (entry.count ?? 1) > 1);
              const isExpanded = Boolean(expandedEntryIds[entry.id]);
              const isBusy = writeBusyEntryId === entry.id;
              const draftWrite = writeInputs[entry.id] ?? '';

              return (
                <Fragment key={entry.id}>
                  <tr
                    className="hover:bg-slate-50/80 dark:hover:bg-slate-900/40 transition-colors"
                  >
                    <td className="py-2 px-4 font-mono tabular-nums align-top">
                      <div className="font-semibold text-slate-900 dark:text-slate-100">
                        {formatModbusAddressHex(entry.address)}
                      </div>
                      <div className="text-[10px] text-slate-400">#{entry.address + 1}</div>
                    </td>

                    <td className="py-2 px-2 font-mono text-[11px] text-slate-500 dark:text-slate-400 align-top">
                      {TABLE_LABELS[entry.table]}
                    </td>

                    <td className="py-2 px-3 align-top">
                      <div className="flex items-start gap-1.5">
                        {hasBits && (
                          <button
                            type="button"
                            onClick={() => toggleExpand(entry.id)}
                            aria-label="Toggle bit details"
                            className="mt-0.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
                          >
                            {isExpanded ? (
                              <ChevronDown className="w-3.5 h-3.5" />
                            ) : (
                              <ChevronRight className="w-3.5 h-3.5" />
                            )}
                          </button>
                        )}
                        <div>
                          <div className="font-medium text-slate-900 dark:text-slate-100">
                            {entry.meaning}
                          </div>
                          {entry.group && (
                            <div className="text-[11px] text-slate-400 dark:text-slate-500">
                              {entry.group}
                            </div>
                          )}
                        </div>
                      </div>
                    </td>

                    <td className="py-2 px-3 font-mono text-[11px] text-slate-500 dark:text-slate-400 align-top whitespace-nowrap">
                      {entry.format.toUpperCase()}
                      {entry.count > 1 ? `[${entry.count}]` : ''}
                      {entry.scale && entry.scale !== 1 ? ` ×${entry.scale}` : ''}
                    </td>

                    <td className="py-2 px-3 font-mono tabular-nums text-[11px] text-slate-500 dark:text-slate-400 align-top">
                      {live ? live.rawHex : '—'}
                    </td>

                    <td className="py-2 px-3 font-mono tabular-nums align-top">
                      {!live ? (
                        <span className="text-slate-400 dark:text-slate-600">—</span>
                      ) : live.errorText ? (
                        <span className="text-rose-600 dark:text-rose-400">{live.errorText}</span>
                      ) : entry.format === 'enum' ? (
                        <div>
                          <span className={`font-sans font-semibold ${SEVERITY_TEXT_STYLES[live.severity]}`}>
                            {live.enumLabel ?? 'Unknown Code'}
                          </span>
                          <span className="ml-2 text-[11px] text-slate-400">
                            ({live.enumCode ?? '—'})
                          </span>
                        </div>
                      ) : (
                        <span className={`font-semibold ${SEVERITY_TEXT_STYLES[live.severity]}`}>
                          {live.displayValue}
                        </span>
                      )}
                    </td>

                    <td className="py-2 px-4 text-right align-top">
                      {entry.access !== 'rw' ? (
                        <span className="text-[11px] text-slate-400 dark:text-slate-600 font-mono">
                          RO
                        </span>
                      ) : entry.table === 'coil' && entry.format === 'bool' ? (
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={!isConnected || passiveMode || isBusy}
                            onClick={() => onWriteCoil(entry, !(live?.numericValue === 1))}
                            className={`px-2.5 py-1 rounded text-[11px] font-semibold transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                              live?.numericValue === 1
                                ? 'bg-slate-200 dark:bg-slate-800 text-slate-800 dark:text-slate-200 hover:bg-slate-300 dark:hover:bg-slate-700'
                                : 'bg-sky-600 hover:bg-sky-700 text-white'
                            }`}
                          >
                            {isBusy
                              ? '...'
                              : live?.numericValue === 1
                                ? 'Set OFF'
                                : 'Set ON'}
                          </button>
                        </div>
                      ) : entry.table === 'holding' ? (
                        <div className="inline-flex items-center justify-end gap-1.5">
                          <input
                            type="text"
                            value={draftWrite}
                            onChange={(e) =>
                              setWriteInputs((prev) => ({ ...prev, [entry.id]: e.target.value }))
                            }
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' && isConnected && !passiveMode && !isBusy) {
                                onWriteRegister(entry, draftWrite);
                              }
                            }}
                            placeholder={entry.format === 'hex' || entry.format === 'bitfield' ? '0x0001' : 'Value'}
                            disabled={!isConnected || passiveMode}
                            className="w-24 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-2 py-1 text-[11px] font-mono text-slate-900 dark:text-slate-100 disabled:opacity-45"
                          />
                          <button
                            type="button"
                            disabled={!isConnected || passiveMode || isBusy || !draftWrite.trim()}
                            onClick={() => onWriteRegister(entry, draftWrite)}
                            className="px-2.5 py-1 rounded bg-sky-600 hover:bg-sky-700 text-white text-[11px] font-semibold cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                          >
                            {isBusy ? '...' : 'Write'}
                          </button>
                        </div>
                      ) : (
                        <span className="text-[11px] text-slate-400 font-mono">RO</span>
                      )}
                    </td>
                  </tr>

                  {hasBits && isExpanded && (
                    <tr key={`${entry.id}-bits`} className="bg-slate-50/60 dark:bg-[#0D121D]">
                      <td colSpan={7} className="px-10 py-2.5">
                        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-5 gap-1.5">
                          {Array.from(
                            {
                              length:
                                entry.format === 'bool_array'
                                  ? entry.count
                                  : Math.max(entry.bitLabels?.length ?? 0, 16),
                            },
                            (_, bitIdx) => {
                              const label =
                                entry.bitLabels?.[bitIdx] ||
                                (entry.format === 'bool_array'
                                  ? `Coil ${entry.address + 1 + bitIdx}`
                                  : `Bit ${bitIdx}`);
                              const isOn =
                                entry.format === 'bool_array'
                                  ? Boolean(live?.rawBools?.[bitIdx])
                                  : Boolean(((live?.numericValue ?? 0) >> bitIdx) & 1);
                              return (
                                <div
                                  key={bitIdx}
                                  className={`px-2 py-1 rounded border text-[11px] font-mono flex items-center justify-between gap-2 ${
                                    isOn
                                      ? 'border-rose-500/40 bg-rose-50 dark:bg-rose-950/30 text-rose-700 dark:text-rose-300 font-semibold'
                                      : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-[#131A27] text-slate-500 dark:text-slate-400'
                                  }`}
                                >
                                  <span className="truncate">{label}</span>
                                  <span>{isOn ? '1' : '0'}</span>
                                </div>
                              );
                            }
                          )}
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* Non-intrusive Collapsible Modbus Wire Log Drawer */}
      {wireLogOpen && (
        <div className="no-print h-56 shrink-0 border-t border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-[#0D121D] flex flex-col">
          {/* Drawer Header & Filters */}
          <div className="px-3 py-1.5 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111827] flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-[11px] font-semibold text-slate-800 dark:text-slate-100 inline-flex items-center gap-1.5">
                <Terminal className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400" />
                Wire Log
              </span>
              <span className="text-[11px] font-mono text-slate-400 dark:text-slate-500 hidden sm:inline">
                TO {pollStats.timeoutCount} · CRC {pollStats.crcErrorCount} · EXC{' '}
                {pollStats.exceptionCount}
              </span>
              <div className="flex items-center gap-1 ml-1">
                {(
                  [
                    ['all', `All (${wireLogCounts.all})`],
                    ['errors', `Errors (${wireLogCounts.errors})`],
                    ['timeout', `Timeout (${wireLogCounts.timeout})`],
                    ['crc_error', `CRC (${wireLogCounts.crc})`],
                    ['exception', `Exc (${wireLogCounts.exception})`],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setWireLogFilter(key)}
                    className={`px-2 py-0.5 rounded text-[11px] font-medium transition-colors cursor-pointer ${
                      wireLogFilter === key
                        ? 'bg-slate-900 dark:bg-slate-700 text-white'
                        : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={handleToggleWireLogPause}
                className={`inline-flex items-center gap-1 px-2 py-1 rounded border text-[11px] font-medium cursor-pointer ${
                  wireLogPaused
                    ? 'border-amber-500/50 bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-300'
                    : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
              >
                {wireLogPaused ? <Play className="w-3 h-3" /> : <Pause className="w-3 h-3" />}
                {wireLogPaused ? 'Resume' : 'Pause'}
              </button>
              <button
                type="button"
                onClick={handleClearLogs}
                disabled={activeWireLogs.length === 0}
                className="inline-flex items-center gap-1 px-2 py-1 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] text-[11px] font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <Trash2 className="w-3 h-3" />
                Clear
              </button>
              <button
                type="button"
                onClick={handleExportWireLogs}
                disabled={filteredWireLogs.length === 0}
                className="inline-flex items-center gap-1 px-2 py-1 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] text-[11px] font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <Download className="w-3 h-3" />
                Export
              </button>
              <button
                type="button"
                onClick={() => setWireLogOpen(false)}
                aria-label="Close wire log"
                className="p-1 rounded text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          {/* Drawer Log List */}
          <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-slate-200/70 dark:divide-slate-800/70 font-mono text-[11px]">
            {filteredWireLogs.length === 0 ? (
              <div className="h-full flex items-center justify-center text-slate-400 dark:text-slate-500 font-sans text-xs px-4 text-center">
                {activeWireLogs.length === 0
                  ? 'No Modbus exchanges recorded yet. Poll or write a register to inspect raw TX/RX frames.'
                  : 'No exchanges match the selected filter.'}
              </div>
            ) : (
              filteredWireLogs.map((item) => {
                const fcHex = `0x${item.fc.toString(16).toUpperCase().padStart(2, '0')}`;
                const badgeClass =
                  item.status === 'ok'
                    ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30'
                    : item.status === 'timeout'
                      ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30'
                      : 'bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/30';
                const badgeLabel =
                  item.status === 'ok'
                    ? 'OK'
                    : item.status === 'timeout'
                      ? 'TIMEOUT'
                      : item.status === 'crc_error'
                        ? 'CRC_ERR'
                        : item.status === 'exception'
                          ? 'EXC'
                          : 'TX_ERR';

                return (
                  <div
                    key={item.id}
                    className="px-3 py-1.5 hover:bg-white/80 dark:hover:bg-slate-900/50 transition-colors"
                  >
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="flex items-center gap-2 min-w-0 flex-wrap">
                        <span className="text-slate-400 dark:text-slate-500 tabular-nums">
                          {formatLogTimestamp(item.timestamp)}
                        </span>
                        <span
                          className={`px-1.5 py-0.5 rounded border text-[10px] font-semibold tracking-wide ${badgeClass}`}
                        >
                          {badgeLabel}
                        </span>
                        <span className="text-slate-500 dark:text-slate-400">
                          {item.kind.toUpperCase()} · ID {item.slaveId} · FC {fcHex}
                        </span>
                        <span className="text-slate-800 dark:text-slate-200 font-semibold truncate">
                          {item.targetLabel}
                        </span>
                        <span
                          className={
                            item.status === 'ok'
                              ? 'text-slate-500 dark:text-slate-400'
                              : item.status === 'timeout'
                                ? 'text-amber-700 dark:text-amber-300 font-medium'
                                : 'text-rose-600 dark:text-rose-400 font-medium'
                          }
                        >
                          — {item.statusDetail}
                        </span>
                      </div>
                      <span className="text-slate-400 dark:text-slate-500 tabular-nums shrink-0">
                        {item.latencyMs}ms
                      </span>
                    </div>

                    <div className="mt-1 grid grid-cols-1 lg:grid-cols-2 gap-x-4 gap-y-0.5 text-[11px] leading-relaxed break-all">
                      <div className="text-slate-600 dark:text-slate-300">
                        <span className="text-sky-600 dark:text-sky-400 font-semibold mr-1.5">
                          TX
                        </span>
                        <span>{item.txHex || '—'}</span>
                      </div>
                      <div className="text-slate-600 dark:text-slate-300">
                        <span
                          className={`font-semibold mr-1.5 ${
                            item.status === 'ok'
                              ? 'text-emerald-600 dark:text-emerald-400'
                              : item.rxHex
                                ? 'text-amber-600 dark:text-amber-400'
                                : 'text-slate-400 dark:text-slate-500'
                          }`}
                        >
                          RX
                        </span>
                        {item.rxHex ? (
                          <span>
                            {item.rxHex}
                            {item.status === 'timeout' && (
                              <span className="ml-2 text-amber-600 dark:text-amber-400 font-sans text-[10px]">
                                (unexpected/partial bytes before timeout)
                              </span>
                            )}
                          </span>
                        ) : (
                          <span className="text-slate-400 dark:text-slate-500 font-sans italic">
                            {item.status === 'tx_error' ? '(not transmitted)' : '(0 B received)'}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}
        </>
      )}
    </div>
  );
}
