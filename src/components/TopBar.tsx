import { Moon, Plug, Power, Sun, PanelRightClose, PanelRightOpen } from 'lucide-react';
import type { PortDescriptor, SerialPortConfig } from '../types/serial';

interface TopBarProps {
  isConnected: boolean;
  isConnecting: boolean;
  selectedPort: PortDescriptor | null;
  config: SerialPortConfig;
  darkMode: boolean;
  rightPanelOpen: boolean;
  onToggleDarkMode: () => void;
  onToggleRightPanel: () => void;
  onConnectToggle: () => void;
}

export function TopBar({
  isConnected,
  isConnecting,
  selectedPort,
  config,
  darkMode,
  rightPanelOpen,
  onToggleDarkMode,
  onToggleRightPanel,
  onConnectToggle,
}: TopBarProps) {
  return (
    <header className="h-14 shrink-0 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F141F] px-5 flex items-center justify-between gap-8">
      {/* Zone 1: Single-line Brand Title */}
      <div className="flex items-center gap-4 min-w-0">
        <span className="text-base font-bold tracking-tight text-slate-900 dark:text-slate-100 whitespace-nowrap shrink-0">
          Baudelaire
        </span>
      </div>

      {/* Zone 2: Clean Contextual Link / Connection Context (unboxed text, no pills) */}
      <div className="hidden md:flex items-center gap-3 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums truncate">
        <span className="truncate max-w-[260px]">
          {selectedPort ? selectedPort.label : 'No port selected'}
        </span>
        <span aria-hidden="true">/</span>
        <span className="whitespace-nowrap shrink-0">
          {config.baudRate} {config.dataBits}
          {config.parity[0].toUpperCase()}
          {config.stopBits}
        </span>
        <span aria-hidden="true">/</span>
        <span
          className={`whitespace-nowrap shrink-0 font-medium ${
            isConnected
              ? config.passiveMode
                ? 'text-amber-600 dark:text-amber-400'
                : 'text-emerald-600 dark:text-emerald-400'
              : 'text-slate-500 dark:text-slate-400'
          }`}
        >
          {isConnected
            ? config.passiveMode
              ? 'Passive RS-485 Listening'
              : 'Connected'
            : 'Disconnected'}
        </span>
      </div>

      {/* Zone 3: Primary Connection Action + Clean Workspace Utility Icons */}
      <div className="flex items-center gap-2.5 shrink-0">
        <button
          type="button"
          onClick={onToggleDarkMode}
          aria-label={darkMode ? 'Switch to light theme' : 'Switch to dark theme'}
          title={darkMode ? 'Light theme' : 'Dark theme'}
          className="p-2 rounded-lg border border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800/70 transition-colors cursor-pointer"
        >
          {darkMode ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
        </button>

        <button
          type="button"
          onClick={onToggleRightPanel}
          aria-label={rightPanelOpen ? 'Hide macros and scripts panel' : 'Show macros and scripts panel'}
          title={rightPanelOpen ? 'Hide Macros & Scripts' : 'Show Macros & Scripts'}
          className="p-2 rounded-lg border border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800/70 transition-colors cursor-pointer"
        >
          {rightPanelOpen ? (
            <PanelRightClose className="w-4 h-4" />
          ) : (
            <PanelRightOpen className="w-4 h-4" />
          )}
        </button>

        <button
          type="button"
          onClick={onConnectToggle}
          disabled={isConnecting || !selectedPort}
          className={`inline-flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
            isConnected
              ? 'bg-rose-600 hover:bg-rose-700 text-white'
              : 'bg-sky-600 hover:bg-sky-700 text-white'
          }`}
        >
          {isConnected ? (
            <>
              <Power className="w-3.5 h-3.5" />
              Disconnect
            </>
          ) : (
            <>
              <Plug className="w-3.5 h-3.5" />
              {isConnecting ? 'Connecting...' : 'Connect Port'}
            </>
          )}
        </button>
      </div>
    </header>
  );
}
