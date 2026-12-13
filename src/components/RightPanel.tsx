import { useState } from 'react';
import {
  CheckCircle2,
  Play,
  Plus,
  Repeat,
  Save,
  Square,
  Trash2,
  XCircle,
} from 'lucide-react';
import type {
  LineEndingType,
  MacroItem,
  ScriptLogEntry,
  ScriptRunStatus,
  TestScript,
} from '../types/serial';
import { formatTimestamp } from '../utils/serialProtocol';

interface RightPanelProps {
  macros: MacroItem[];
  activeRepeatMacroId: string | null;
  isConnected: boolean;
  passiveMode: boolean;
  scripts: TestScript[];
  selectedScriptId: string;
  scriptLogs: ScriptLogEntry[];
  scriptStatus: ScriptRunStatus;
  onRunMacro: (macro: MacroItem) => void;
  onToggleMacroRepeat: (macro: MacroItem) => void;
  onAddMacro: (macro: Omit<MacroItem, 'id'>) => void;
  onDeleteMacro: (macroId: string) => void;
  onSelectScript: (scriptId: string) => void;
  onUpdateScriptCode: (scriptId: string, code: string) => void;
  onCreateScript: (name: string) => void;
  onDeleteScript: (scriptId: string) => void;
  onRunScript: (script: TestScript) => void;
  onAbortScript: () => void;
  onClearScriptLogs: () => void;
}

export function RightPanel({
  macros,
  activeRepeatMacroId,
  isConnected,
  passiveMode,
  scripts,
  selectedScriptId,
  scriptLogs,
  scriptStatus,
  onRunMacro,
  onToggleMacroRepeat,
  onAddMacro,
  onDeleteMacro,
  onSelectScript,
  onUpdateScriptCode,
  onCreateScript,
  onDeleteScript,
  onRunScript,
  onAbortScript,
  onClearScriptLogs,
}: RightPanelProps) {
  const [activeTab, setActiveTab] = useState<'macros' | 'scripts'>('macros');

  // New macro form state
  const [addingMacro, setAddingMacro] = useState(false);
  const [mName, setMName] = useState('');
  const [mCategory, setMCategory] = useState('Custom');
  const [mFormat, setMFormat] = useState<'hex' | 'ascii'>('hex');
  const [mPayload, setMPayload] = useState('');
  const [mLineEnding, setMLineEnding] = useState<LineEndingType>('cr');
  const [mAppendCrc, setMAppendCrc] = useState(false);
  const [mRepeatMs, setMRepeatMs] = useState(1000);

  // Script creation inline state
  const [creatingScript, setCreatingScript] = useState(false);
  const [newScriptName, setNewScriptName] = useState('');

  const activeScript = scripts.find((s) => s.id === selectedScriptId) || scripts[0] || null;

  const handleCreateMacroSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!mName.trim() || !mPayload.trim()) return;
    onAddMacro({
      name: mName.trim(),
      category: mCategory.trim() || 'Custom',
      format: mFormat,
      payload: mPayload.trim(),
      lineEnding: mFormat === 'ascii' ? mLineEnding : 'none',
      appendModbusCrc: mFormat === 'hex' ? mAppendCrc : false,
      repeatIntervalMs: Math.max(100, mRepeatMs || 1000),
      description: `${mFormat.toUpperCase()} command`,
    });
    setMName('');
    setMPayload('');
    setAddingMacro(false);
  };

  const handleCreateScriptSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newScriptName.trim()) return;
    onCreateScript(newScriptName.trim());
    setNewScriptName('');
    setCreatingScript(false);
  };

  return (
    <aside className="w-[360px] xl:w-[390px] shrink-0 border-l border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-[#0D121C] flex flex-col min-h-0">
      {/* Top Tab Switcher */}
      <div className="p-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2">
        <div className="flex-1 grid grid-cols-2 p-0.5 rounded-lg bg-slate-200/70 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700/80">
          <button
            type="button"
            onClick={() => setActiveTab('macros')}
            className={`py-1.5 rounded-md text-xs font-semibold transition-colors cursor-pointer ${
              activeTab === 'macros'
                ? 'bg-white dark:bg-[#161E2E] text-slate-900 dark:text-slate-100 shadow-xs'
                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
            }`}
          >
            Macros ({macros.length})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('scripts')}
            className={`py-1.5 rounded-md text-xs font-semibold transition-colors cursor-pointer ${
              activeTab === 'scripts'
                ? 'bg-white dark:bg-[#161E2E] text-slate-900 dark:text-slate-100 shadow-xs'
                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
            }`}
          >
            Test Scripts
          </button>
        </div>
      </div>

      {activeTab === 'macros' ? (
        <div className="flex-1 min-h-0 flex flex-col">
          <div className="px-4 py-2.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
            <span className="text-xs font-medium text-slate-600 dark:text-slate-400">
              Quick Command Presets
            </span>
            <button
              type="button"
              onClick={() => setAddingMacro((v) => !v)}
              className="inline-flex items-center gap-1 text-xs font-semibold text-sky-600 dark:text-sky-400 hover:underline cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              {addingMacro ? 'Cancel' : 'New Macro'}
            </button>
          </div>

          {addingMacro && (
            <form
              onSubmit={handleCreateMacroSubmit}
              className="p-4 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-[#121825] space-y-3"
            >
              <div className="grid grid-cols-2 gap-2">
                <input
                  type="text"
                  required
                  value={mName}
                  onChange={(e) => setMName(e.target.value)}
                  placeholder="Macro name"
                  className="rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100"
                />
                <input
                  type="text"
                  value={mCategory}
                  onChange={(e) => setMCategory(e.target.value)}
                  placeholder="Group (e.g. Modbus)"
                  className="rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100"
                />
              </div>

              <div className="flex items-center gap-2">
                <select
                  value={mFormat}
                  onChange={(e) => setMFormat(e.target.value as 'hex' | 'ascii')}
                  className="rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] px-2.5 py-1.5 text-xs font-semibold text-slate-900 dark:text-slate-100"
                >
                  <option value="hex">HEX</option>
                  <option value="ascii">ASCII</option>
                </select>
                <input
                  type="text"
                  required
                  value={mPayload}
                  onChange={(e) => setMPayload(e.target.value)}
                  placeholder={mFormat === 'hex' ? '01 03 00 00 00 02' : 'status'}
                  className="flex-1 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] px-2.5 py-1.5 text-xs font-mono text-slate-900 dark:text-slate-100"
                />
              </div>

              <div className="flex items-center justify-between gap-2 text-xs">
                {mFormat === 'hex' ? (
                  <label className="inline-flex items-center gap-1.5 text-slate-600 dark:text-slate-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={mAppendCrc}
                      onChange={(e) => setMAppendCrc(e.target.checked)}
                      className="rounded border-slate-300"
                    />
                    Append CRC-16
                  </label>
                ) : (
                  <select
                    value={mLineEnding}
                    onChange={(e) => setMLineEnding(e.target.value as LineEndingType)}
                    className="rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] px-2 py-1 text-xs font-mono text-slate-800 dark:text-slate-200"
                  >
                    <option value="cr">CR (\r)</option>
                    <option value="lf">LF (\n)</option>
                    <option value="crlf">CRLF (\r\n)</option>
                    <option value="none">None</option>
                  </select>
                )}

                <div className="flex items-center gap-1.5">
                  <span className="text-[11px] text-slate-500">Poll (ms):</span>
                  <input
                    type="number"
                    min={100}
                    step={100}
                    value={mRepeatMs}
                    onChange={(e) => setMRepeatMs(Number(e.target.value))}
                    className="w-20 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] px-2 py-1 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100"
                  />
                </div>
              </div>

              <button
                type="submit"
                className="w-full py-2 rounded-lg bg-sky-600 hover:bg-sky-700 text-white text-xs font-semibold cursor-pointer"
              >
                Save Macro
              </button>
            </form>
          )}

          {/* Macro List */}
          <div className="flex-1 overflow-y-auto p-3 space-y-2">
            {macros.map((macro) => {
              const isRepeating = activeRepeatMacroId === macro.id;
              return (
                <div
                  key={macro.id}
                  className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#131A27] p-3 space-y-2"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
                        {macro.name}
                      </div>
                      <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400">
                        <span>{macro.category}</span>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono">{macro.format.toUpperCase()}</span>
                        {macro.appendModbusCrc && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>CRC-16</span>
                          </>
                        )}
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => onDeleteMacro(macro.id)}
                      aria-label={`Delete macro ${macro.name}`}
                      className="p-1 rounded text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>

                  <div className="rounded bg-slate-100 dark:bg-[#0B0F17] px-2.5 py-1.5 font-mono text-[11px] text-slate-700 dark:text-slate-300 truncate">
                    {macro.payload}
                  </div>

                  <div className="flex items-center justify-between gap-2 pt-0.5">
                    <button
                      type="button"
                      onClick={() => onToggleMacroRepeat(macro)}
                      disabled={!isConnected || passiveMode}
                      title="Toggle periodic repeat polling"
                      className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border text-[11px] font-medium transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
                        isRepeating
                          ? 'border-amber-500/60 bg-amber-50 dark:bg-amber-950/35 text-amber-700 dark:text-amber-300'
                          : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                      }`}
                    >
                      <Repeat className="w-3 h-3" />
                      {isRepeating
                        ? 'Stop Loop'
                        : `Loop ${macro.repeatIntervalMs > 0 ? `${macro.repeatIntervalMs}ms` : '1s'}`}
                    </button>

                    <button
                      type="button"
                      onClick={() => onRunMacro(macro)}
                      disabled={!isConnected || passiveMode}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-slate-900 dark:bg-sky-600 hover:bg-slate-800 dark:hover:bg-sky-700 text-white text-xs font-medium transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
                    >
                      <Play className="w-3 h-3" />
                      Send
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        /* Automated Testing Scripting Engine */
        <div className="flex-1 min-h-0 flex flex-col">
          {/* Script Selector Bar */}
          <div className="p-3 border-b border-slate-200 dark:border-slate-800 space-y-2">
            <div className="flex items-center gap-1.5">
              <select
                value={activeScript?.id ?? ''}
                onChange={(e) => onSelectScript(e.target.value)}
                disabled={scriptStatus === 'running'}
                className="flex-1 min-w-0 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-2.5 py-1.5 text-xs font-medium text-slate-900 dark:text-slate-100"
              >
                {scripts.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>

              <button
                type="button"
                onClick={() => setCreatingScript((v) => !v)}
                title="Create new test script"
                className="p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
              </button>

              {activeScript && scripts.length > 1 && (
                <button
                  type="button"
                  onClick={() => onDeleteScript(activeScript.id)}
                  disabled={scriptStatus === 'running'}
                  title="Delete selected script"
                  className="p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] text-slate-600 dark:text-slate-300 hover:text-rose-600 cursor-pointer disabled:opacity-45"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            {creatingScript && (
              <form onSubmit={handleCreateScriptSubmit} className="flex items-center gap-1.5">
                <input
                  type="text"
                  required
                  value={newScriptName}
                  onChange={(e) => setNewScriptName(e.target.value)}
                  placeholder="New test suite name..."
                  className="flex-1 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B0F17] px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100"
                />
                <button
                  type="submit"
                  className="px-3 py-1.5 rounded-md bg-sky-600 text-white text-xs font-semibold cursor-pointer"
                >
                  Add
                </button>
              </form>
            )}

            <div className="flex items-center justify-between gap-2">
              <div className="text-[11px] text-slate-500 dark:text-slate-400">
                API: <code className="text-sky-600 dark:text-sky-400">port.sendHex</code>,{' '}
                <code className="text-sky-600 dark:text-sky-400">waitForHex</code>,{' '}
                <code className="text-sky-600 dark:text-sky-400">assert</code>
              </div>

              {scriptStatus === 'running' ? (
                <button
                  type="button"
                  onClick={onAbortScript}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold cursor-pointer"
                >
                  <Square className="w-3 h-3" />
                  Abort
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => activeScript && onRunScript(activeScript)}
                  disabled={!activeScript || !isConnected || passiveMode}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
                >
                  <Play className="w-3 h-3" />
                  Run Test
                </button>
              )}
            </div>
          </div>

          {/* Code Editor */}
          {activeScript && (
            <div className="flex-1 min-h-[180px] flex flex-col border-b border-slate-200 dark:border-slate-800">
              <textarea
                value={activeScript.code}
                onChange={(e) => onUpdateScriptCode(activeScript.id, e.target.value)}
                spellCheck={false}
                className="flex-1 w-full p-3 bg-white dark:bg-[#090D14] text-slate-900 dark:text-slate-100 font-mono text-[11.5px] leading-relaxed resize-none focus:outline-none"
              />
            </div>
          )}

          {/* Execution Runner Output */}
          <div className="h-52 shrink-0 flex flex-col bg-slate-50 dark:bg-[#0B0F17]">
            <div className="px-3 py-2 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between text-xs">
              <div className="flex items-center gap-2">
                <span className="font-semibold text-slate-700 dark:text-slate-200">
                  Test Runner Output
                </span>
                {scriptStatus === 'passed' && (
                  <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400 font-medium">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    Passed
                  </span>
                )}
                {(scriptStatus === 'failed' || scriptStatus === 'aborted') && (
                  <span className="inline-flex items-center gap-1 text-rose-600 dark:text-rose-400 font-medium">
                    <XCircle className="w-3.5 h-3.5" />
                    {scriptStatus === 'aborted' ? 'Aborted' : 'Failed'}
                  </span>
                )}
                {scriptStatus === 'running' && (
                  <span className="text-sky-600 dark:text-sky-400 font-medium">Running...</span>
                )}
              </div>

              <button
                type="button"
                onClick={onClearScriptLogs}
                className="text-[11px] text-slate-500 hover:text-slate-900 dark:hover:text-slate-200 cursor-pointer"
              >
                Clear
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-2.5 font-mono text-[11px] space-y-1">
              {scriptLogs.length === 0 ? (
                <div className="text-slate-400 dark:text-slate-500 italic p-1">
                  {isConnected
                    ? passiveMode
                      ? 'Disable Passive RS-485 Mode to run automated TX/RX test scripts.'
                      : 'Click Run Test to execute the automated test script against the connected port.'
                    : 'Connect to a serial port or simulator to execute test scripts.'}
                </div>
              ) : (
                scriptLogs.map((log) => {
                  const color =
                    log.level === 'pass'
                      ? 'text-emerald-600 dark:text-emerald-400 font-semibold'
                      : log.level === 'fail' || log.level === 'error'
                        ? 'text-rose-600 dark:text-rose-400 font-semibold'
                        : log.level === 'tx'
                          ? 'text-sky-600 dark:text-sky-400'
                          : log.level === 'rx'
                            ? 'text-amber-600 dark:text-amber-400'
                            : 'text-slate-600 dark:text-slate-300';
                  return (
                    <div key={log.id} className="flex items-start gap-2 leading-snug">
                      <span className="text-slate-400 dark:text-slate-500 shrink-0 tabular-nums">
                        {formatTimestamp(log.timestamp)}
                      </span>
                      <span className={`${color} break-all`}>{log.message}</span>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>
      )}
    </aside>
  );
}

// Keep Save icon referenced cleanly if needed for future extensions
void Save;
