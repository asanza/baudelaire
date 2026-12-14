import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ArrowDown,
  Binary,
  BookmarkPlus,
  Clock,
  Download,
  Eraser,
  Lock,
  Search,
  Send,
  ShieldAlert,
  Terminal as TerminalIcon,
  X,
} from 'lucide-react';
import type {
  FrameDirection,
  LineEndingType,
  SerialFrame,
  TerminalViewMode,
} from '../types/serial';
import type { VtScreenState } from '../utils/vt100Engine';
import { keyEventToVtBytes } from '../utils/vt100Engine';
import {
  buildRawTerminalLines,
  computeModbusCrc16,
  encodeAsciiWithLineEnding,
  formatAsciiPrintable,
  formatHexBytes,
  formatRawAsciiString,
  formatTimestamp,
  parseHexInput,
} from '../utils/serialProtocol';

interface TerminalViewportProps {
  frames: SerialFrame[];
  vtScreen: VtScreenState;
  viewMode: TerminalViewMode;
  autoScroll: boolean;
  showTimestamps: boolean;
  passiveMode: boolean;
  isConnected: boolean;
  loadedSessionName: string | null;
  onSetViewMode: (mode: TerminalViewMode) => void;
  onToggleAutoScroll: () => void;
  onToggleTimestamps: () => void;
  onDisablePassiveMode: () => void;
  onClear: () => void;
  onOpenSaveModal: () => void;
  onExport: (format: 'json' | 'csv' | 'txt' | 'hex') => void;
  onSendBytes: (bytes: number[], labelHint?: string) => Promise<void>;
  onConnectClick: () => void;
  onReturnToLive: () => void;
  plotterNode?: ReactNode;
  modbusNode?: ReactNode;
}

const DIRECTION_STYLES: Record<FrameDirection, string> = {
  TX: 'text-sky-600 dark:text-sky-400',
  RX: 'text-emerald-600 dark:text-emerald-400',
  BUS: 'text-amber-600 dark:text-amber-400',
  SYS: 'text-slate-500 dark:text-slate-400',
};

export function TerminalViewport({
  frames,
  vtScreen,
  viewMode,
  autoScroll,
  showTimestamps,
  passiveMode,
  isConnected,
  loadedSessionName,
  onSetViewMode,
  onToggleAutoScroll,
  onToggleTimestamps,
  onDisablePassiveMode,
  onClear,
  onOpenSaveModal,
  onExport,
  onSendBytes,
  onConnectClick,
  onReturnToLive,
  plotterNode,
  modbusNode,
}: TerminalViewportProps) {
  const [directionFilter, setDirectionFilter] = useState<'ALL' | 'RX' | 'TX' | 'BUS'>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedFrame, setSelectedFrame] = useState<SerialFrame | null>(null);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);

  // Raw Terminal display state
  const [rawShowHex, setRawShowHex] = useState(false);

  // Composer state
  const [composerFormat, setComposerFormat] = useState<'hex' | 'ascii'>('hex');
  const [composerText, setComposerText] = useState('01 03 00 00 00 02');
  const [lineEnding, setLineEnding] = useState<LineEndingType>('cr');
  const [cmdHistory, setCmdHistory] = useState<string[]>([]);
  const [historyIdx, setHistoryIdx] = useState(-1);
  const [composerError, setComposerError] = useState<string | null>(null);

  // VT100 focus state
  const [vtFocused, setVtFocused] = useState(false);

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const rawScrollContainerRef = useRef<HTMLDivElement | null>(null);
  const vtContainerRef = useRef<HTMLDivElement | null>(null);
  const exportMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const handleOutsideClick = (e: MouseEvent) => {
      if (exportMenuRef.current && !exportMenuRef.current.contains(e.target as Node)) {
        setExportMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    return () => document.removeEventListener('mousedown', handleOutsideClick);
  }, []);

  const filteredFrames = useMemo(() => {
    if (viewMode !== 'packet') return [];
    const q = searchQuery.trim().toLowerCase();
    return frames.filter((f) => {
      if (directionFilter !== 'ALL' && f.direction !== directionFilter) return false;
      if (!q) return true;
      const hex = formatHexBytes(f.bytes).toLowerCase();
      return (
        hex.includes(q) ||
        f.text.toLowerCase().includes(q) ||
        (f.busNode?.toLowerCase().includes(q) ?? false) ||
        (f.decodedHint?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [frames, directionFilter, searchQuery, viewMode]);

  const rawLines = useMemo(() => {
    if (viewMode !== 'raw') return [];
    const lines = buildRawTerminalLines(frames, directionFilter);
    const q = searchQuery.trim().toLowerCase();
    if (!q) return lines;
    return lines.filter((line) => {
      if (line.direction === 'SYS') {
        return (line.sysText ?? '').toLowerCase().includes(q);
      }
      const ascii = formatRawAsciiString(line.bytes).toLowerCase();
      const hex = formatHexBytes(line.bytes).toLowerCase();
      return ascii.includes(q) || hex.includes(q);
    });
  }, [frames, directionFilter, searchQuery, viewMode]);

  // Auto-scroll effect for packet monitor
  useEffect(() => {
    if (autoScroll && viewMode === 'packet' && scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = scrollContainerRef.current.scrollHeight;
    }
  }, [filteredFrames, autoScroll, viewMode]);

  // Auto-scroll effect for raw terminal
  useEffect(() => {
    if (autoScroll && viewMode === 'raw' && rawScrollContainerRef.current) {
      rawScrollContainerRef.current.scrollTop = rawScrollContainerRef.current.scrollHeight;
    }
  }, [rawLines, autoScroll, viewMode, rawShowHex]);

  // Auto-scroll effect for VT100 terminal
  useEffect(() => {
    if (autoScroll && viewMode === 'vt100' && vtContainerRef.current) {
      vtContainerRef.current.scrollTop = vtContainerRef.current.scrollHeight;
    }
  }, [vtScreen, autoScroll, viewMode]);

  const hexPreview = useMemo(() => {
    if (composerFormat !== 'hex') return null;
    return parseHexInput(composerText);
  }, [composerFormat, composerText]);

  const handleAppendCrc16 = () => {
    const parsed = parseHexInput(composerText);
    if (!parsed.valid || parsed.bytes.length === 0) {
      setComposerError(parsed.error || 'Enter hex bytes before appending CRC-16.');
      return;
    }
    const [lo, hi] = computeModbusCrc16(parsed.bytes);
    setComposerText(formatHexBytes([...parsed.bytes, lo, hi]));
    setComposerError(null);
  };

  const handleSendCommand = async () => {
    setComposerError(null);
    if (passiveMode) {
      setComposerError('Transmit blocked while Passive RS-485 mode is active.');
      return;
    }
    if (!isConnected) {
      setComposerError('Connect to a serial port before transmitting.');
      return;
    }

    if (composerFormat === 'hex') {
      const parsed = parseHexInput(composerText);
      if (!parsed.valid) {
        setComposerError(parsed.error || 'Invalid hex sequence.');
        return;
      }
      if (parsed.bytes.length === 0) {
        setComposerError('Enter at least one hex byte to transmit.');
        return;
      }
      try {
        await onSendBytes(parsed.bytes);
        setCmdHistory((prev) => [composerText, ...prev.slice(0, 39)]);
        setHistoryIdx(-1);
      } catch (err) {
        setComposerError(err instanceof Error ? err.message : 'Send failed');
      }
    } else {
      if (!composerText && lineEnding === 'none') return;
      const bytes = encodeAsciiWithLineEnding(composerText, lineEnding);
      try {
        await onSendBytes(bytes);
        setCmdHistory((prev) => [composerText, ...prev.slice(0, 39)]);
        setHistoryIdx(-1);
        setComposerText('');
      } catch (err) {
        setComposerError(err instanceof Error ? err.message : 'Send failed');
      }
    }
  };

  const handleComposerKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      void handleSendCommand();
    } else if (e.key === 'ArrowUp' && cmdHistory.length > 0) {
      e.preventDefault();
      const nextIdx = Math.min(cmdHistory.length - 1, historyIdx + 1);
      setHistoryIdx(nextIdx);
      setComposerText(cmdHistory[nextIdx]);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (historyIdx > 0) {
        const nextIdx = historyIdx - 1;
        setHistoryIdx(nextIdx);
        setComposerText(cmdHistory[nextIdx]);
      } else {
        setHistoryIdx(-1);
        setComposerText('');
      }
    }
  };

  const handleVtKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!isConnected || passiveMode) return;
    const bytes = keyEventToVtBytes({
      key: e.key,
      ctrlKey: e.ctrlKey,
      altKey: e.altKey,
      metaKey: e.metaKey,
    });
    if (bytes) {
      e.preventDefault();
      void onSendBytes(bytes);
    }
  };

  const scrollToBottom = () => {
    if (viewMode === 'packet' && scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = scrollContainerRef.current.scrollHeight;
    } else if (viewMode === 'raw' && rawScrollContainerRef.current) {
      rawScrollContainerRef.current.scrollTop = rawScrollContainerRef.current.scrollHeight;
    } else if (viewMode === 'vt100' && vtContainerRef.current) {
      vtContainerRef.current.scrollTop = vtContainerRef.current.scrollHeight;
    }
  };

  const handleSelectMode = (mode: TerminalViewMode) => {
    onSetViewMode(mode);
    if (mode === 'raw' && composerFormat === 'hex' && composerText === '01 03 00 00 00 02') {
      setComposerFormat('ascii');
      setComposerText('');
      setComposerError(null);
    }
  };

  return (
    <main className="flex-1 min-w-0 flex flex-col bg-white dark:bg-[#0B0F17]">
      {/* Workspace Toolbar */}
      <div className="px-4 py-2.5 border-b border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-[#0E131E] flex flex-wrap items-center justify-between gap-3">
        {/* Left: Mode Switch + Stream Toggles */}
        <div className="flex items-center gap-2 flex-wrap">
          <div className="inline-flex items-center p-0.5 rounded-lg bg-slate-200/70 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700/80">
            <button
              type="button"
              onClick={() => handleSelectMode('packet')}
              className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                viewMode === 'packet'
                  ? 'bg-white dark:bg-[#161E2E] text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
              }`}
            >
              Hex &amp; Packet Monitor
            </button>
            <button
              type="button"
              onClick={() => handleSelectMode('raw')}
              className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                viewMode === 'raw'
                  ? 'bg-white dark:bg-[#161E2E] text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
              }`}
            >
              Raw Terminal
            </button>
            <button
              type="button"
              onClick={() => handleSelectMode('vt100')}
              className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                viewMode === 'vt100'
                  ? 'bg-white dark:bg-[#161E2E] text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
              }`}
            >
              VT100 Terminal
            </button>
            <button
              type="button"
              onClick={() => handleSelectMode('plotter')}
              className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                viewMode === 'plotter'
                  ? 'bg-white dark:bg-[#161E2E] text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
              }`}
            >
              Plotter
            </button>
            <button
              type="button"
              onClick={() => handleSelectMode('modbus')}
              className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                viewMode === 'modbus'
                  ? 'bg-white dark:bg-[#161E2E] text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
              }`}
            >
              Modbus
            </button>
          </div>

          {viewMode !== 'plotter' && viewMode !== 'modbus' && (
            <>
              {viewMode === 'raw' && (
                <button
                  type="button"
                  onClick={() => setRawShowHex((prev) => !prev)}
                  aria-pressed={rawShowHex}
                  title="Toggle between raw ASCII text and hexadecimal byte display"
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    rawShowHex
                      ? 'border-sky-500/50 bg-sky-50 dark:bg-sky-950/40 text-sky-700 dark:text-sky-300'
                      : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-[#131A27] text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                  }`}
                >
                  <Binary className="w-3.5 h-3.5" />
                  Show as Hex
                </button>
              )}

              <button
                type="button"
                onClick={onToggleTimestamps}
                aria-pressed={showTimestamps}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  showTimestamps
                    ? 'border-sky-500/50 bg-sky-50 dark:bg-sky-950/40 text-sky-700 dark:text-sky-300'
                    : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-[#131A27] text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                <Clock className="w-3.5 h-3.5" />
                Timestamps
              </button>

              <button
                type="button"
                onClick={onToggleAutoScroll}
                aria-pressed={autoScroll}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  autoScroll
                    ? 'border-sky-500/50 bg-sky-50 dark:bg-sky-950/40 text-sky-700 dark:text-sky-300'
                    : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-[#131A27] text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                <ArrowDown className="w-3.5 h-3.5" />
                Auto-scroll
              </button>
            </>
          )}
        </div>

        {/* Right: Filter + Save / Export / Clear */}
        {viewMode !== 'plotter' && viewMode !== 'modbus' && (
          <div className="flex items-center gap-2">
            {(viewMode === 'packet' || viewMode === 'raw') && (
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Filter hex or ASCII..."
                  className="w-40 lg:w-48 pl-8 pr-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#131A27] text-xs text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-sky-500/40"
                />
              </div>
            )}

            <button
              type="button"
              onClick={onOpenSaveModal}
              disabled={frames.length === 0}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#131A27] text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
            >
              <BookmarkPlus className="w-3.5 h-3.5" />
              Save Session
            </button>

            <div className="relative" ref={exportMenuRef}>
              <button
                type="button"
                onClick={() => setExportMenuOpen((prev) => !prev)}
                disabled={frames.length === 0}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#131A27] text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
              >
                <Download className="w-3.5 h-3.5" />
                Export
              </button>

              {exportMenuOpen && (
                <div className="absolute right-0 mt-1.5 w-44 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] shadow-lg py-1 z-30">
                  <button
                    type="button"
                    onClick={() => {
                      onExport('json');
                      setExportMenuOpen(false);
                    }}
                    className="w-full text-left px-3 py-2 text-xs text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                  >
                    JSON Structured (.json)
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      onExport('csv');
                      setExportMenuOpen(false);
                    }}
                    className="w-full text-left px-3 py-2 text-xs text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                  >
                    CSV Table (.csv)
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      onExport('txt');
                      setExportMenuOpen(false);
                    }}
                    className="w-full text-left px-3 py-2 text-xs text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                  >
                    Plain ASCII Log (.txt)
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      onExport('hex');
                      setExportMenuOpen(false);
                    }}
                    className="w-full text-left px-3 py-2 text-xs text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                  >
                    Formatted Hex Dump (.hex)
                  </button>
                </div>
              )}
            </div>

            <button
              type="button"
              onClick={onClear}
              title="Clear terminal buffer"
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#131A27] text-xs font-medium text-slate-600 dark:text-slate-300 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Eraser className="w-3.5 h-3.5" />
              Clear
            </button>
          </div>
        )}
      </div>

      {/* Sub-bar when viewing an archived session or direction filters */}
      {viewMode !== 'plotter' && viewMode !== 'modbus' && (
        <div className="px-4 py-1.5 border-b border-slate-200 dark:border-slate-800/80 bg-white dark:bg-[#0B0F17] flex items-center justify-between gap-4 text-xs">
          {viewMode === 'packet' || viewMode === 'raw' ? (
            <div className="flex items-center gap-1">
              {(['ALL', 'RX', 'TX', 'BUS'] as const).map((dir) => (
                <button
                  key={dir}
                  type="button"
                  onClick={() => setDirectionFilter(dir)}
                  className={`px-2.5 py-1 rounded text-[11px] font-medium transition-colors cursor-pointer ${
                    directionFilter === dir
                      ? 'bg-slate-900 dark:bg-slate-800 text-white'
                      : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                  }`}
                >
                  {dir === 'ALL' ? (viewMode === 'raw' ? 'All Stream' : 'All Frames') : dir}
                </button>
              ))}
              {viewMode === 'raw' && (
                <span className="ml-2 text-[11px] text-slate-400 dark:text-slate-500 hidden sm:inline">
                  {rawShowHex ? 'Displaying raw hexadecimal bytes' : 'Displaying raw ASCII strings'}
                </span>
              )}
            </div>
          ) : (
            <div className="text-[11px] text-slate-500 dark:text-slate-400">
              {passiveMode
                ? 'Passive RS-485 listen mode active — keyboard transmit is locked'
                : 'Click inside the VT100 screen to capture keyboard input (supports Ctrl+C, Arrow keys, ANSI colors)'}
            </div>
          )}

          <div className="flex items-center gap-3 text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
            {loadedSessionName && (
              <div className="flex items-center gap-2 text-sky-600 dark:text-sky-400 font-sans">
                <span>Viewing saved session: {loadedSessionName}</span>
                <button
                  type="button"
                  onClick={onReturnToLive}
                  className="underline hover:no-underline font-medium cursor-pointer"
                >
                  Resume Live Buffer
                </button>
              </div>
            )}
            <span>
              {viewMode === 'raw' ? `${rawLines.length} lines` : `${filteredFrames.length} frames`}
            </span>
          </div>
        </div>
      )}

      {/* Primary Viewport Body */}
      <div className="flex-1 min-h-0 relative flex flex-col">
        {viewMode === 'plotter' ? (
          plotterNode
        ) : viewMode === 'modbus' ? (
          modbusNode
        ) : viewMode === 'packet' ? (
          <div
            ref={scrollContainerRef}
            className="flex-1 overflow-y-auto font-mono text-xs divide-y divide-slate-100 dark:divide-slate-800/60"
          >
            {filteredFrames.length === 0 ? (
              <div className="h-full flex flex-col items-center justify-center p-8 text-center">
                <TerminalIcon className="w-8 h-8 text-slate-300 dark:text-slate-700 mb-3" />
                <p className="text-sm font-medium text-slate-700 dark:text-slate-200 font-sans">
                  {frames.length === 0 ? 'Serial capture buffer is empty' : 'No frames match current filter'}
                </p>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 max-w-md font-sans">
                  {isConnected
                    ? 'Listening for incoming bytes or RS-485 bus frames. Send a hex command or trigger a macro below.'
                    : 'Connect to a physical USB-Serial/RS-485 port or start one of the built-in hardware simulators.'}
                </p>
                {!isConnected && frames.length === 0 && (
                  <button
                    type="button"
                    onClick={onConnectClick}
                    className="mt-4 px-4 py-2 rounded-lg bg-sky-600 hover:bg-sky-700 text-white text-xs font-semibold font-sans cursor-pointer"
                  >
                    Connect Port
                  </button>
                )}
              </div>
            ) : (
              filteredFrames.map((frame) => {
                const isSelected = selectedFrame?.id === frame.id;
                const hexStr = formatHexBytes(frame.bytes);
                const asciiStr = formatAsciiPrintable(frame.bytes);
                return (
                  <div
                    key={frame.id}
                    onClick={() => setSelectedFrame(isSelected ? null : frame)}
                    className={`px-4 py-2 flex items-start gap-3 cursor-pointer transition-colors ${
                      isSelected
                        ? 'bg-sky-50/80 dark:bg-sky-950/35'
                        : 'hover:bg-slate-50 dark:hover:bg-slate-900/50'
                    }`}
                  >
                    {showTimestamps && (
                      <div className="w-36 shrink-0 text-[11px] text-slate-500 dark:text-slate-400 tabular-nums pt-0.5">
                        <span>{formatTimestamp(frame.timestamp)}</span>
                        <span className="ml-1.5 text-slate-400 dark:text-slate-500">
                          +{frame.deltaMs.toFixed(0)}ms
                        </span>
                      </div>
                    )}

                    <div
                      className={`w-10 shrink-0 font-semibold text-[11px] pt-0.5 ${DIRECTION_STYLES[frame.direction]}`}
                    >
                      {frame.direction}
                    </div>

                    <div className="flex-1 min-w-0 space-y-0.5">
                      <div className="flex items-baseline justify-between gap-4">
                        <div className="text-slate-900 dark:text-slate-100 break-all leading-relaxed">
                          {frame.direction === 'SYS' ? (
                            <span className="text-slate-500 dark:text-slate-400 font-sans">
                              {frame.text}
                            </span>
                          ) : (
                            hexStr
                          )}
                        </div>
                        <div className="text-[11px] text-slate-400 dark:text-slate-500 shrink-0 tabular-nums">
                          {frame.bytes.length} B
                        </div>
                      </div>

                      {frame.direction !== 'SYS' && (
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px]">
                          <span className="text-slate-500 dark:text-slate-400 truncate max-w-md">
                            {asciiStr}
                          </span>
                          {frame.busNode && (
                            <span className="text-amber-700 dark:text-amber-400 font-sans">
                              {frame.busNode}
                            </span>
                          )}
                          {frame.decodedHint && (
                            <span className="text-emerald-700 dark:text-emerald-400 font-sans">
                              {frame.decodedHint}
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        ) : viewMode === 'raw' ? (
          /* Raw Serial Terminal Stream (ASCII or Hex) */
          <div
            ref={rawScrollContainerRef}
            className="flex-1 overflow-y-auto bg-white dark:bg-[#090D14] text-slate-900 dark:text-slate-100 px-4 py-3 font-mono text-[13px] leading-[1.55] select-text"
          >
            {rawLines.length === 0 ? (
              <div className="h-full flex flex-col items-center justify-center p-8 text-center">
                <TerminalIcon className="w-8 h-8 text-slate-300 dark:text-slate-700 mb-3" />
                <p className="text-sm font-medium text-slate-700 dark:text-slate-200 font-sans">
                  {frames.length === 0 ? 'Serial terminal buffer is empty' : 'No output matches current filter'}
                </p>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 max-w-md font-sans">
                  {isConnected
                    ? 'Listening for serial stream. Raw ASCII strings appear line by line — toggle Show as Hex in the toolbar anytime.'
                    : 'Connect to a serial port to stream raw ASCII or hexadecimal output.'}
                </p>
                {!isConnected && frames.length === 0 && (
                  <button
                    type="button"
                    onClick={onConnectClick}
                    className="mt-4 px-4 py-2 rounded-lg bg-sky-600 hover:bg-sky-700 text-white text-xs font-semibold font-sans cursor-pointer"
                  >
                    Connect Port
                  </button>
                )}
              </div>
            ) : (
              rawLines.map((line) => {
                if (line.direction === 'SYS') {
                  return (
                    <div
                      key={line.id}
                      className="flex items-baseline gap-3 py-0.5 text-[11px] text-slate-400 dark:text-slate-500 italic"
                    >
                      {showTimestamps && (
                        <span className="shrink-0 tabular-nums select-none">
                          {formatTimestamp(line.timestamp)}
                        </span>
                      )}
                      <span className="font-sans">{line.sysText}</span>
                    </div>
                  );
                }

                const content = rawShowHex
                  ? formatHexBytes(line.bytes)
                  : formatRawAsciiString(line.bytes);

                return (
                  <div
                    key={line.id}
                    className="flex items-baseline gap-2.5 py-0.5 hover:bg-slate-50 dark:hover:bg-white/[0.03] rounded px-1 -mx-1"
                  >
                    {showTimestamps && (
                      <span className="shrink-0 text-[11px] text-slate-400 dark:text-slate-500 tabular-nums select-none">
                        {formatTimestamp(line.timestamp)}
                      </span>
                    )}
                    <span
                      className={`w-7 shrink-0 text-[11px] font-semibold select-none ${DIRECTION_STYLES[line.direction]}`}
                    >
                      {line.direction}
                    </span>
                    <span
                      className={`flex-1 min-w-0 break-all ${
                        rawShowHex
                          ? 'tabular-nums text-slate-800 dark:text-slate-200'
                          : 'whitespace-pre-wrap text-slate-900 dark:text-slate-100'
                      }`}
                    >
                      {content.length > 0 ? content : '\u00A0'}
                    </span>
                  </div>
                );
              })
            )}
          </div>
        ) : (
          /* VT100 / ANSI Terminal Screen */
          <div
            ref={vtContainerRef}
            tabIndex={0}
            onFocus={() => setVtFocused(true)}
            onBlur={() => setVtFocused(false)}
            onKeyDown={handleVtKeyDown}
            className={`flex-1 overflow-y-auto bg-[#090D14] text-slate-100 p-4 font-mono text-[13px] leading-[1.45] outline-none cursor-text select-text ${
              vtFocused ? 'ring-1 ring-inset ring-sky-500/50' : ''
            }`}
          >
            {vtScreen.scrollback.map((row, rIdx) => (
              <div key={`sb-${rIdx}`} className="whitespace-pre">
                {row.map((cell, cIdx) => (
                  <span
                    key={cIdx}
                    style={{
                      color: cell.inverse ? '#090D14' : cell.fg ?? undefined,
                      backgroundColor: cell.inverse ? cell.fg ?? '#e2e8f0' : cell.bg ?? undefined,
                      fontWeight: cell.bold ? 600 : undefined,
                      opacity: cell.dim ? 0.65 : undefined,
                      textDecoration: cell.underline ? 'underline' : undefined,
                    }}
                  >
                    {cell.char}
                  </span>
                ))}
              </div>
            ))}
            {vtScreen.grid.map((row, rIdx) => (
              <div key={`row-${rIdx}`} className="whitespace-pre">
                {row.map((cell, cIdx) => {
                  const isCursor = vtFocused && rIdx === vtScreen.cursorRow && cIdx === vtScreen.cursorCol;
                  return (
                    <span
                      key={cIdx}
                      className={isCursor ? 'bg-sky-400 text-slate-950' : undefined}
                      style={
                        isCursor
                          ? undefined
                          : {
                              color: cell.inverse ? '#090D14' : cell.fg ?? undefined,
                              backgroundColor: cell.inverse
                                ? cell.fg ?? '#e2e8f0'
                                : cell.bg ?? undefined,
                              fontWeight: cell.bold ? 600 : undefined,
                              opacity: cell.dim ? 0.65 : undefined,
                              textDecoration: cell.underline ? 'underline' : undefined,
                            }
                      }
                    >
                      {cell.char}
                    </span>
                  );
                })}
              </div>
            ))}
          </div>
        )}

        {/* Resume auto-scroll floating button when paused */}
        {viewMode !== 'plotter' && viewMode !== 'modbus' && !autoScroll && (
          <button
            type="button"
            onClick={scrollToBottom}
            className="absolute bottom-3 right-4 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-900 dark:bg-slate-800 text-white text-xs font-medium shadow-md hover:bg-slate-800 dark:hover:bg-slate-700 cursor-pointer"
          >
            <ArrowDown className="w-3.5 h-3.5" />
            Jump to Bottom
          </button>
        )}
      </div>

      {/* Selected Frame Byte Inspector */}
      {viewMode === 'packet' && selectedFrame && (
        <div className="border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-[#0F1522] px-4 py-3 space-y-2">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-3 text-xs">
              <span className="font-semibold text-slate-900 dark:text-slate-100">
                Frame Inspector
              </span>
              <span className="text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                {selectedFrame.bytes.length} bytes · {formatTimestamp(selectedFrame.timestamp)}
              </span>
              {selectedFrame.decodedHint && (
                <span className="text-emerald-700 dark:text-emerald-400 font-medium">
                  {selectedFrame.decodedHint}
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={() => setSelectedFrame(null)}
              className="p-1 rounded text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto font-mono text-[11px] tabular-nums">
            {selectedFrame.bytes.map((b, idx) => (
              <div
                key={idx}
                className="px-2 py-1 rounded border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#141B29] text-center min-w-[44px]"
              >
                <div className="text-[10px] text-slate-400">#{idx}</div>
                <div className="font-semibold text-slate-900 dark:text-slate-100">
                  {b.toString(16).toUpperCase().padStart(2, '0')}
                </div>
                <div className="text-[10px] text-slate-500">
                  {b >= 32 && b <= 126 ? `'${String.fromCharCode(b)}'` : `${b}`}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Command Composer Dock (Hex & Packet Monitor and Raw Terminal modes) */}
      {(viewMode === 'packet' || viewMode === 'raw') && (
        <div className="border-t border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-[#0E131E] p-3 space-y-2">
          {passiveMode ? (
            <div className="flex items-center justify-between gap-3 rounded-lg border border-amber-500/40 bg-amber-50/80 dark:bg-amber-950/25 px-3.5 py-2.5 text-xs">
              <div className="flex items-center gap-2 text-amber-800 dark:text-amber-300">
                <Lock className="w-4 h-4 shrink-0" />
                <span>
                  <strong>Passive RS-485 Listen Mode</strong> is active. Transmit is locked to avoid bus collisions.
                </span>
              </div>
              <button
                type="button"
                onClick={onDisablePassiveMode}
                className="px-3 py-1.5 rounded-md bg-amber-600 hover:bg-amber-700 text-white text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer"
              >
                Unlock TX
              </button>
            </div>
          ) : (
            <>
              <div className="flex items-center gap-2">
                {/* HEX / ASCII Mode Switch */}
                <div className="inline-flex items-center p-0.5 rounded-lg bg-slate-200/80 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 shrink-0">
                  <button
                    type="button"
                    onClick={() => {
                      setComposerFormat('hex');
                      setComposerError(null);
                    }}
                    className={`px-2.5 py-1 rounded-md text-xs font-semibold transition-colors cursor-pointer ${
                      composerFormat === 'hex'
                        ? 'bg-white dark:bg-[#161E2E] text-slate-900 dark:text-slate-100 shadow-xs'
                        : 'text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    HEX
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setComposerFormat('ascii');
                      setComposerError(null);
                    }}
                    className={`px-2.5 py-1 rounded-md text-xs font-semibold transition-colors cursor-pointer ${
                      composerFormat === 'ascii'
                        ? 'bg-white dark:bg-[#161E2E] text-slate-900 dark:text-slate-100 shadow-xs'
                        : 'text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    ASCII
                  </button>
                </div>

                {/* Input Box */}
                <input
                  type="text"
                  value={composerText}
                  onChange={(e) => {
                    setComposerText(e.target.value);
                    setComposerError(null);
                  }}
                  onKeyDown={handleComposerKeyDown}
                  placeholder={
                    composerFormat === 'hex'
                      ? 'Enter hex bytes, e.g. 01 03 00 00 00 02'
                      : 'Enter ASCII command, e.g. status or *IDN?'
                  }
                  className="flex-1 min-w-0 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-3 py-2 text-xs font-mono text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-sky-500/40"
                />

                {/* Format-specific Controls */}
                {composerFormat === 'hex' ? (
                  <button
                    type="button"
                    onClick={handleAppendCrc16}
                    title="Calculate and append Modbus CRC-16 (Lo, Hi)"
                    className="px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    + CRC-16
                  </button>
                ) : (
                  <select
                    value={lineEnding}
                    onChange={(e) => setLineEnding(e.target.value as LineEndingType)}
                    aria-label="Line ending"
                    className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-2.5 py-2 text-xs font-mono text-slate-700 dark:text-slate-200 shrink-0"
                  >
                    <option value="cr">CR (\r)</option>
                    <option value="lf">LF (\n)</option>
                    <option value="crlf">CRLF (\r\n)</option>
                    <option value="none">No EOL</option>
                  </select>
                )}

                <button
                  type="button"
                  onClick={() => void handleSendCommand()}
                  disabled={!isConnected}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-sky-600 hover:bg-sky-700 text-white text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
                >
                  <Send className="w-3.5 h-3.5" />
                  Send
                </button>
              </div>

              <div className="flex items-center justify-between text-[11px] px-0.5">
                {composerError ? (
                  <span className="text-rose-600 dark:text-rose-400 flex items-center gap-1">
                    <ShieldAlert className="w-3.5 h-3.5" />
                    {composerError}
                  </span>
                ) : composerFormat === 'hex' ? (
                  <span className="text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                    {hexPreview?.valid
                      ? `${hexPreview.bytes.length} byte${hexPreview.bytes.length === 1 ? '' : 's'} ready`
                      : hexPreview?.error}
                  </span>
                ) : (
                  <span className="text-slate-500 dark:text-slate-400">
                    Press Enter to transmit · Up/Down for command history
                  </span>
                )}

                <span className="text-slate-400 dark:text-slate-500 hidden sm:inline">
                  {isConnected ? 'Ready to transmit' : 'Port disconnected'}
                </span>
              </div>
            </>
          )}
        </div>
      )}
    </main>
  );
}
