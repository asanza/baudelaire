import { useRef, useState } from 'react';
import { Download, Plus, Trash2, Upload, X } from 'lucide-react';
import type {
  ModbusRegisterEntry,
  ModbusRegisterMap,
  ModbusTableType,
  ModbusValueFormat,
  ModbusWordOrder,
} from '../types/modbus';
import {
  formatModbusAddressHex,
  getDefaultCountForFormat,
  validateModbusMapJson,
} from '../utils/modbusEngine';
import { triggerFileDownload } from '../utils/serialProtocol';

interface ModbusConfigModalProps {
  map: ModbusRegisterMap;
  onSave: (updated: ModbusRegisterMap, createNew?: boolean) => void;
  onClose: () => void;
}

const TABLES: ModbusTableType[] = ['holding', 'input', 'coil', 'discrete'];
const FORMATS: ModbusValueFormat[] = [
  'uint16',
  'int16',
  'uint32',
  'int32',
  'float32',
  'enum',
  'bitfield',
  'bool',
  'bool_array',
  'hex',
  'ascii',
];
const WORD_ORDERS: ModbusWordOrder[] = ['ABCD', 'CDAB', 'BADC', 'DCBA'];

export function ModbusConfigModal({ map, onSave, onClose }: ModbusConfigModalProps) {
  const [tab, setTab] = useState<'visual' | 'json'>('visual');
  const [draft, setDraft] = useState<ModbusRegisterMap>(
    () => JSON.parse(JSON.stringify(map)) as ModbusRegisterMap
  );
  const [jsonText, setJsonText] = useState<string>(() => JSON.stringify(map, null, 2));
  const [jsonError, setJsonError] = useState<string | null>(null);
  const [expandedEnumId, setExpandedEnumId] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const syncDraft = (next: ModbusRegisterMap) => {
    setDraft(next);
    setJsonText(JSON.stringify(next, null, 2));
    setJsonError(null);
  };

  const handleTabChange = (nextTab: 'visual' | 'json') => {
    if (nextTab === 'json') {
      setJsonText(JSON.stringify(draft, null, 2));
      setJsonError(null);
      setTab('json');
    } else {
      const check = validateModbusMapJson(jsonText);
      if (!check.valid || !check.map) {
        setJsonError(check.error || 'Fix JSON errors before switching to Visual Builder.');
        return;
      }
      setDraft(check.map);
      setJsonError(null);
      setTab('visual');
    }
  };

  const handleJsonChange = (val: string) => {
    setJsonText(val);
    const check = validateModbusMapJson(val);
    if (!check.valid || !check.map) {
      setJsonError(check.error || 'Invalid JSON');
    } else {
      setJsonError(null);
      setDraft(check.map);
    }
  };

  const handleImportFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const raw = String(reader.result ?? '');
      const check = validateModbusMapJson(raw);
      if (!check.valid || !check.map) {
        setJsonError(check.error || 'Invalid Modbus JSON map.');
        setTab('json');
        setJsonText(raw);
      } else {
        syncDraft({ ...check.map, id: `modbus-${Date.now()}` });
      }
    };
    reader.readAsText(file);
    e.target.value = '';
  };

  const handleExport = () => {
    const slug = draft.name.toLowerCase().replace(/[^a-z0-9-_]+/g, '-') || 'modbus-map';
    triggerFileDownload(`${slug}.modbus.json`, JSON.stringify(draft, null, 2), 'application/json');
  };

  const updateEntry = (entryId: string, patch: Partial<ModbusRegisterEntry>) => {
    syncDraft({
      ...draft,
      entries: draft.entries.map((e) => (e.id === entryId ? { ...e, ...patch } : e)),
    });
  };

  const addEntry = () => {
    const nextAddr =
      draft.entries.length > 0
        ? Math.max(...draft.entries.map((e) => e.address + Math.max(1, e.count)))
        : 0;
    const added: ModbusRegisterEntry = {
      id: `entry-${Date.now()}`,
      address: nextAddr,
      table: 'holding',
      count: 1,
      format: 'uint16',
      meaning: `Register ${formatModbusAddressHex(nextAddr)}`,
      access: 'ro',
    };
    syncDraft({ ...draft, entries: [...draft.entries, added] });
  };

  const removeEntry = (entryId: string) => {
    if (draft.entries.length <= 1) return;
    syncDraft({ ...draft, entries: draft.entries.filter((e) => e.id !== entryId) });
  };

  const handleSave = (asCopy = false) => {
    if (tab === 'json') {
      const check = validateModbusMapJson(jsonText);
      if (!check.valid || !check.map) {
        setJsonError(check.error || 'Fix JSON errors before saving.');
        return;
      }
      onSave(
        asCopy ? { ...check.map, id: `modbus-${Date.now()}`, name: `${check.map.name} (Copy)` } : check.map,
        asCopy
      );
      return;
    }

    onSave(
      asCopy ? { ...draft, id: `modbus-${Date.now()}`, name: `${draft.name} (Copy)` } : draft,
      asCopy
    );
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-[2px] flex items-center justify-center p-4">
      <div className="w-full max-w-5xl max-h-[90vh] flex flex-col rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#111723] shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-4">
          <div className="flex items-center gap-4">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Modbus Register Map Configuration
            </h2>
            <div className="inline-flex items-center p-0.5 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700">
              <button
                type="button"
                onClick={() => handleTabChange('visual')}
                className={`px-3 py-1 rounded-md text-xs font-medium cursor-pointer ${
                  tab === 'visual'
                    ? 'bg-white dark:bg-[#161E2E] text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                Visual Builder
              </button>
              <button
                type="button"
                onClick={() => handleTabChange('json')}
                className={`px-3 py-1 rounded-md text-xs font-medium cursor-pointer ${
                  tab === 'json'
                    ? 'bg-white dark:bg-[#161E2E] text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                JSON Editor
              </button>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,application/json"
              onChange={handleImportFile}
              className="hidden"
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
            >
              <Upload className="w-3.5 h-3.5" />
              Import JSON
            </button>
            <button
              type="button"
              onClick={handleExport}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              Export JSON
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 min-h-0 overflow-y-auto p-5 space-y-5">
          {tab === 'json' ? (
            <div className="space-y-2 h-full flex flex-col">
              <textarea
                value={jsonText}
                onChange={(e) => handleJsonChange(e.target.value)}
                spellCheck={false}
                rows={22}
                className="w-full flex-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] p-3 text-xs font-mono text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500/40"
              />
              {jsonError && (
                <div className="text-xs text-rose-600 dark:text-rose-400 font-medium">
                  {jsonError}
                </div>
              )}
            </div>
          ) : (
            <>
              {/* Device Map Metadata */}
              <div className="grid grid-cols-1 md:grid-cols-6 gap-3">
                <div className="md:col-span-2 space-y-1">
                  <label className="block text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    Map Name
                  </label>
                  <input
                    type="text"
                    value={draft.name}
                    onChange={(e) => syncDraft({ ...draft, name: e.target.value })}
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-3 py-1.5 text-xs text-slate-900 dark:text-slate-100"
                  />
                </div>
                <div className="space-y-1">
                  <label className="block text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    Slave ID (1–247)
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={247}
                    value={draft.slaveId}
                    onChange={(e) =>
                      syncDraft({
                        ...draft,
                        slaveId: Math.min(247, Math.max(1, Number(e.target.value) || 1)),
                      })
                    }
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-3 py-1.5 text-xs font-mono text-slate-900 dark:text-slate-100"
                  />
                </div>
                <div className="space-y-1">
                  <label className="block text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    Poll Interval (ms)
                  </label>
                  <input
                    type="number"
                    min={10}
                    step={10}
                    value={draft.pollIntervalMs}
                    onChange={(e) =>
                      syncDraft({
                        ...draft,
                        pollIntervalMs: Math.max(10, Number(e.target.value) || 100),
                      })
                    }
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-3 py-1.5 text-xs font-mono text-slate-900 dark:text-slate-100"
                  />
                </div>
                <div className="space-y-1">
                  <label className="block text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    Timeout (ms)
                  </label>
                  <input
                    type="number"
                    min={20}
                    step={10}
                    value={draft.responseTimeoutMs}
                    onChange={(e) =>
                      syncDraft({
                        ...draft,
                        responseTimeoutMs: Math.max(20, Number(e.target.value) || 200),
                      })
                    }
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-3 py-1.5 text-xs font-mono text-slate-900 dark:text-slate-100"
                  />
                </div>
                <div className="space-y-1">
                  <label className="block text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    32-bit Word Order
                  </label>
                  <select
                    value={draft.defaultWordOrder}
                    onChange={(e) =>
                      syncDraft({ ...draft, defaultWordOrder: e.target.value as ModbusWordOrder })
                    }
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-2.5 py-1.5 text-xs font-mono text-slate-900 dark:text-slate-100"
                  >
                    {WORD_ORDERS.map((wo) => (
                      <option key={wo} value={wo}>
                        {wo}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {/* Entries Editor */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                    Registers &amp; Coils ({draft.entries.length})
                  </h3>
                  <button
                    type="button"
                    onClick={addEntry}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-sky-600 hover:bg-sky-700 text-white text-xs font-medium cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    Add Entry
                  </button>
                </div>

                <div className="border border-slate-200 dark:border-slate-800 rounded-lg divide-y divide-slate-100 dark:divide-slate-800/80">
                  {draft.entries.map((entry) => {
                    const showMeta = expandedEnumId === entry.id;
                    return (
                      <div key={entry.id} className="p-2.5 space-y-2">
                        <div className="grid grid-cols-12 gap-2 items-center">
                          <div className="col-span-2">
                            <input
                              type="text"
                              value={formatModbusAddressHex(entry.address)}
                              onChange={(e) => {
                                const raw = e.target.value.trim();
                                const parsed = raw.toLowerCase().startsWith('0x')
                                  ? parseInt(raw, 16)
                                  : Number(raw);
                                if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535) {
                                  updateEntry(entry.id, { address: parsed });
                                }
                              }}
                              title="0-based protocol address (hex or decimal)"
                              className="w-full rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-2 py-1 text-xs font-mono"
                            />
                          </div>
                          <div className="col-span-2">
                            <select
                              value={entry.table}
                              onChange={(e) =>
                                updateEntry(entry.id, { table: e.target.value as ModbusTableType })
                              }
                              className="w-full rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-1.5 py-1 text-xs font-mono"
                            >
                              {TABLES.map((t) => (
                                <option key={t} value={t}>
                                  {t}
                                </option>
                              ))}
                            </select>
                          </div>
                          <div className="col-span-2">
                            <select
                              value={entry.format}
                              onChange={(e) => {
                                const nextFmt = e.target.value as ModbusValueFormat;
                                updateEntry(entry.id, {
                                  format: nextFmt,
                                  count: getDefaultCountForFormat(nextFmt),
                                });
                              }}
                              className="w-full rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-1.5 py-1 text-xs font-mono"
                            >
                              {FORMATS.map((f) => (
                                <option key={f} value={f}>
                                  {f}
                                </option>
                              ))}
                            </select>
                          </div>
                          <div className="col-span-1">
                            <input
                              type="number"
                              min={1}
                              max={125}
                              value={entry.count}
                              onChange={(e) =>
                                updateEntry(entry.id, {
                                  count: Math.max(1, Number(e.target.value) || 1),
                                })
                              }
                              title="Register or coil count"
                              className="w-full rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-2 py-1 text-xs font-mono"
                            />
                          </div>
                          <div className="col-span-3">
                            <input
                              type="text"
                              value={entry.meaning}
                              onChange={(e) => updateEntry(entry.id, { meaning: e.target.value })}
                              placeholder="Meaning / label"
                              className="w-full rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-2 py-1 text-xs"
                            />
                          </div>
                          <div className="col-span-1">
                            <select
                              value={entry.access}
                              onChange={(e) =>
                                updateEntry(entry.id, {
                                  access: e.target.value === 'rw' ? 'rw' : 'ro',
                                })
                              }
                              className="w-full rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-1 py-1 text-xs font-mono"
                            >
                              <option value="ro">RO</option>
                              <option value="rw">RW</option>
                            </select>
                          </div>
                          <div className="col-span-1 flex items-center justify-end gap-1">
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedEnumId(showMeta ? null : entry.id)
                              }
                              className="px-1.5 py-1 rounded border border-slate-200 dark:border-slate-700 text-[10px] font-mono text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                            >
                              {showMeta ? 'Less' : 'More'}
                            </button>
                            <button
                              type="button"
                              onClick={() => removeEntry(entry.id)}
                              disabled={draft.entries.length <= 1}
                              className="p-1 text-slate-400 hover:text-rose-600 cursor-pointer disabled:opacity-35"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>

                        {showMeta && (
                          <div className="grid grid-cols-1 md:grid-cols-4 gap-2 pt-1.5 border-t border-slate-100 dark:border-slate-800/70">
                            <div>
                              <label className="block text-[10px] text-slate-400 mb-0.5">
                                Group
                              </label>
                              <input
                                type="text"
                                value={entry.group ?? ''}
                                onChange={(e) =>
                                  updateEntry(entry.id, { group: e.target.value || undefined })
                                }
                                className="w-full rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-2 py-1 text-xs"
                              />
                            </div>
                            <div>
                              <label className="block text-[10px] text-slate-400 mb-0.5">
                                Unit
                              </label>
                              <input
                                type="text"
                                value={entry.unit ?? ''}
                                onChange={(e) =>
                                  updateEntry(entry.id, { unit: e.target.value || undefined })
                                }
                                placeholder="V, Hz, A..."
                                className="w-full rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-2 py-1 text-xs"
                              />
                            </div>
                            <div>
                              <label className="block text-[10px] text-slate-400 mb-0.5">
                                Scale Multiplier
                              </label>
                              <input
                                type="number"
                                step="any"
                                value={entry.scale ?? 1}
                                onChange={(e) =>
                                  updateEntry(entry.id, { scale: Number(e.target.value) || 1 })
                                }
                                className="w-full rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-2 py-1 text-xs font-mono"
                              />
                            </div>
                            <div>
                              <label className="block text-[10px] text-slate-400 mb-0.5">
                                Decimals
                              </label>
                              <input
                                type="number"
                                min={0}
                                max={6}
                                value={entry.decimals ?? 0}
                                onChange={(e) =>
                                  updateEntry(entry.id, { decimals: Number(e.target.value) || 0 })
                                }
                                className="w-full rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-2 py-1 text-xs font-mono"
                              />
                            </div>

                            {entry.format === 'enum' && (
                              <div className="md:col-span-4">
                                <label className="block text-[10px] text-slate-400 mb-0.5">
                                  Enum Meaning Map (JSON object, e.g. {`{"0":"Fault","255":"No error"}`})
                                </label>
                                <textarea
                                  rows={3}
                                  value={JSON.stringify(entry.enumMap ?? {}, null, 2)}
                                  onChange={(e) => {
                                    try {
                                      const parsed = JSON.parse(e.target.value);
                                      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                                        updateEntry(entry.id, { enumMap: parsed as Record<string, string> });
                                      }
                                    } catch {
                                      // Ignore incomplete edits until valid JSON
                                    }
                                  }}
                                  className="w-full rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] p-2 text-[11px] font-mono"
                                />
                              </div>
                            )}

                            {(entry.format === 'bitfield' || entry.format === 'bool_array') && (
                              <div className="md:col-span-4">
                                <label className="block text-[10px] text-slate-400 mb-0.5">
                                  Bit / Coil Labels (comma-separated, LSB first)
                                </label>
                                <input
                                  type="text"
                                  value={(entry.bitLabels ?? []).join(', ')}
                                  onChange={(e) =>
                                    updateEntry(entry.id, {
                                      bitLabels: e.target.value
                                        .split(',')
                                        .map((s) => s.trim())
                                        .filter(Boolean),
                                    })
                                  }
                                  className="w-full rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-2 py-1 text-xs font-mono"
                                />
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            </>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-[#0E131E] flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => handleSave(true)}
            className="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#161E2E] text-xs font-medium text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
          >
            Save as Copy
          </button>
          <button
            type="button"
            onClick={() => handleSave(false)}
            className="px-4 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-700 text-white text-xs font-semibold cursor-pointer"
          >
            Save Register Map
          </button>
        </div>
      </div>
    </div>
  );
}
