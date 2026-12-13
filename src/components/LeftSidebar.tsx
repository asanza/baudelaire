import { useState } from 'react';
import {
  FolderOpen,
  RefreshCw,
  ShieldAlert,
  Trash2,
  Usb,
} from 'lucide-react';
import type {
  DataBitsType,
  FlowControlType,
  ParityType,
  PortDescriptor,
  SavedSession,
  SerialPortConfig,
  StopBitsType,
} from '../types/serial';
import { STANDARD_BAUD_RATES } from '../data/presets';

interface LeftSidebarProps {
  ports: PortDescriptor[];
  selectedPortId: string;
  config: SerialPortConfig;
  isConnected: boolean;
  webSerialSupported: boolean;
  electronAvailable: boolean;
  savedSessions: SavedSession[];
  activeLoadedSessionId: string | null;
  onSelectPort: (portId: string) => void;
  onRefreshPorts: () => void;
  onRequestWebSerial: () => void;
  onUpdateConfig: (partial: Partial<SerialPortConfig>) => void;
  onLoadSession: (session: SavedSession) => void;
  onDeleteSession: (sessionId: string) => void;
}

export function LeftSidebar({
  ports,
  selectedPortId,
  config,
  isConnected,
  webSerialSupported,
  electronAvailable,
  savedSessions,
  activeLoadedSessionId,
  onSelectPort,
  onRefreshPorts,
  onRequestWebSerial,
  onUpdateConfig,
  onLoadSession,
  onDeleteSession,
}: LeftSidebarProps) {
  const isStandardBaud = STANDARD_BAUD_RATES.includes(config.baudRate);
  const [customBaudMode, setCustomBaudMode] = useState(!isStandardBaud);
  const [customBaudText, setCustomBaudText] = useState(String(config.baudRate));

  const handleBaudSelect = (val: string) => {
    if (val === 'custom') {
      setCustomBaudMode(true);
      setCustomBaudText(String(config.baudRate));
    } else {
      setCustomBaudMode(false);
      onUpdateConfig({ baudRate: Number(val) });
    }
  };

  const applyCustomBaud = () => {
    const parsed = parseInt(customBaudText, 10);
    if (!Number.isNaN(parsed) && parsed >= 50 && parsed <= 12000000) {
      onUpdateConfig({ baudRate: parsed });
    }
  };

  return (
    <aside className="w-[272px] shrink-0 border-r border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-[#0D121C] flex flex-col overflow-y-auto">
      {/* Port Configuration Section */}
      <div className="p-4 border-b border-slate-200 dark:border-slate-800 space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
            Serial Port Configuration
          </h2>
          <button
            type="button"
            onClick={onRefreshPorts}
            disabled={isConnected}
            title="Refresh port list"
            className="p-1.5 rounded-md text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 hover:bg-slate-200/60 dark:hover:bg-slate-800/70 transition-colors cursor-pointer disabled:opacity-40"
          >
            <RefreshCw className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* Port Selector */}
        <div className="space-y-1.5">
          <label
            htmlFor="port-select"
            className="block text-xs font-medium text-slate-600 dark:text-slate-400"
          >
            Device Port
          </label>
          <select
            id="port-select"
            value={ports.length === 0 ? '' : selectedPortId}
            onChange={(e) => onSelectPort(e.target.value)}
            disabled={isConnected || ports.length === 0}
            className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-2.5 py-2 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500/40 disabled:opacity-60"
          >
            {ports.length === 0 ? (
              <option value="">No serial ports detected</option>
            ) : (
              ports.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))
            )}
          </select>
          <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-snug">
            {ports.find((p) => p.id === selectedPortId)?.manufacturer ??
              'Connect a USB-Serial/RS-485 adapter and click refresh'}
          </p>
        </div>

        {/* Web Serial USB Hardware Picker (when not in Electron native) */}
        {!electronAvailable && (
          <button
            type="button"
            onClick={onRequestWebSerial}
            disabled={isConnected || !webSerialSupported}
            className="w-full inline-flex items-center justify-center gap-2 px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap"
          >
            <Usb className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400" />
            {webSerialSupported ? 'Pair USB / RS-485 Hardware' : 'Web Serial Unavailable'}
          </button>
        )}

        {/* Baud Rate Selection */}
        <div className="space-y-1.5">
          <label
            htmlFor="baud-select"
            className="block text-xs font-medium text-slate-600 dark:text-slate-400"
          >
            Baud Rate (bps)
          </label>
          <select
            id="baud-select"
            value={customBaudMode ? 'custom' : String(config.baudRate)}
            onChange={(e) => handleBaudSelect(e.target.value)}
            disabled={isConnected}
            className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-2.5 py-2 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500/40 disabled:opacity-60"
          >
            {STANDARD_BAUD_RATES.map((rate) => (
              <option key={rate} value={rate}>
                {rate.toLocaleString()} bps
              </option>
            ))}
            <option value="custom">Custom baud rate...</option>
          </select>

          {customBaudMode && (
            <div className="flex items-center gap-1.5 pt-1">
              <input
                type="number"
                min={50}
                max={12000000}
                value={customBaudText}
                disabled={isConnected}
                onChange={(e) => setCustomBaudText(e.target.value)}
                onBlur={applyCustomBaud}
                onKeyDown={(e) => e.key === 'Enter' && applyCustomBaud()}
                placeholder="e.g. 250000"
                className="flex-1 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-2.5 py-1.5 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500/40"
              />
              <button
                type="button"
                disabled={isConnected}
                onClick={applyCustomBaud}
                className="px-2.5 py-1.5 rounded-md bg-slate-900 dark:bg-slate-700 text-white text-xs font-medium hover:bg-slate-800 dark:hover:bg-slate-600 cursor-pointer disabled:opacity-50"
              >
                Set
              </button>
            </div>
          )}
        </div>

        {/* Framing Parameters */}
        <div className="grid grid-cols-3 gap-2">
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400">
              Data
            </label>
            <select
              value={config.dataBits}
              disabled={isConnected}
              onChange={(e) => onUpdateConfig({ dataBits: Number(e.target.value) as DataBitsType })}
              className="w-full rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-2 py-1.5 text-xs font-mono text-slate-900 dark:text-slate-100 disabled:opacity-60"
            >
              <option value={8}>8</option>
              <option value={7}>7</option>
            </select>
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400">
              Parity
            </label>
            <select
              value={config.parity}
              disabled={isConnected}
              onChange={(e) => onUpdateConfig({ parity: e.target.value as ParityType })}
              className="w-full rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-2 py-1.5 text-xs text-slate-900 dark:text-slate-100 disabled:opacity-60"
            >
              <option value="none">None</option>
              <option value="even">Even</option>
              <option value="odd">Odd</option>
            </select>
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400">
              Stop
            </label>
            <select
              value={config.stopBits}
              disabled={isConnected}
              onChange={(e) => onUpdateConfig({ stopBits: Number(e.target.value) as StopBitsType })}
              className="w-full rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-2 py-1.5 text-xs font-mono text-slate-900 dark:text-slate-100 disabled:opacity-60"
            >
              <option value={1}>1</option>
              <option value={2}>2</option>
            </select>
          </div>
        </div>

        <div className="space-y-1">
          <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">
            Flow Control
          </label>
          <select
            value={config.flowControl}
            disabled={isConnected}
            onChange={(e) => onUpdateConfig({ flowControl: e.target.value as FlowControlType })}
            className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100 disabled:opacity-60"
          >
            <option value="none">None</option>
            <option value="hardware">Hardware (RTS / CTS)</option>
          </select>
        </div>

        {/* RS-485 Passive Bus Monitor Mode */}
        <div className="pt-1 border-t border-slate-200 dark:border-slate-800 space-y-2.5">
          <div className="flex items-start justify-between gap-3">
            <div>
              <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-900 dark:text-slate-100">
                <ShieldAlert className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
                <span>Passive RS-485 Mode</span>
              </div>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 leading-relaxed">
                Listen-only bus sniffer. Locks TX &amp; holds RTS/DE low to avoid half-duplex collisions.
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={config.passiveMode}
              onClick={() => onUpdateConfig({ passiveMode: !config.passiveMode })}
              className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors cursor-pointer ${
                config.passiveMode
                  ? 'bg-amber-500'
                  : 'bg-slate-300 dark:bg-slate-700'
              }`}
            >
              <span
                className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform ${
                  config.passiveMode ? 'translate-x-4.5' : 'translate-x-1'
                }`}
              />
            </button>
          </div>
        </div>
      </div>

      {/* Saved Sessions Library */}
      <div className="p-4 flex-1 flex flex-col min-h-0 space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
            Saved Sessions
          </h2>
          <span className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
            {savedSessions.length} saved
          </span>
        </div>

        {savedSessions.length === 0 ? (
          <div className="rounded-lg border border-dashed border-slate-300 dark:border-slate-700 p-4 text-center space-y-1">
            <p className="text-xs font-medium text-slate-600 dark:text-slate-300">
              No saved sessions yet
            </p>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              Use Save Session in the toolbar to archive captured frames.
            </p>
          </div>
        ) : (
          <div className="space-y-1.5 overflow-y-auto pr-0.5">
            {savedSessions.map((session) => {
              const isLoaded = activeLoadedSessionId === session.id;
              return (
                <div
                  key={session.id}
                  className={`group rounded-lg border px-3 py-2.5 transition-colors ${
                    isLoaded
                      ? 'border-sky-500/60 bg-sky-50/70 dark:bg-sky-950/30'
                      : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-[#131A27] hover:border-slate-300 dark:hover:border-slate-700'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => onLoadSession(session)}
                      className="text-left min-w-0 flex-1 cursor-pointer"
                    >
                      <div className="flex items-center gap-1.5 text-xs font-medium text-slate-900 dark:text-slate-100 truncate">
                        <FolderOpen className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                        <span className="truncate">{session.name}</span>
                      </div>
                      <div className="mt-1 flex items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                        <span>{session.frames.length} frames</span>
                        <span aria-hidden="true">·</span>
                        <span>{session.config.baudRate} bps</span>
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() => onDeleteSession(session.id)}
                      aria-label={`Delete ${session.name}`}
                      className="p-1 rounded text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 opacity-70 group-hover:opacity-100 transition-opacity cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </aside>
  );
}
