import { useMemo, useRef, useState } from 'react';
import { Download, Plus, Trash2, Upload, X } from 'lucide-react';
import type {
  BinaryDataType,
  BinaryMatchRule,
  BinaryPlotChannel,
  DelimitedPlotChannel,
  PathPlotChannel,
  PlotDecoderConfig,
  PlotFramingConfig,
  PlotProfile,
} from '../types/plotter';
import type { LineEndingType, SerialFrame } from '../types/serial';
import {
  CHANNEL_PALETTE,
  decodeCobsFrame,
  decodeFramedPacket,
  validatePlotProfileJson,
} from '../utils/plotEngine';
import { formatAsciiPrintable, formatHexBytes, triggerFileDownload } from '../utils/serialProtocol';

interface PlotConfigModalProps {
  profile: PlotProfile;
  latestFrame: SerialFrame | null;
  onSave: (updated: PlotProfile, createNew?: boolean) => void;
  onClose: () => void;
}

const DTYPES: BinaryDataType[] = [
  'uint8',
  'int8',
  'uint16_be',
  'uint16_le',
  'int16_be',
  'int16_le',
  'uint32_be',
  'uint32_le',
  'int32_be',
  'int32_le',
  'float32_be',
  'float32_le',
];

export function PlotConfigModal({
  profile,
  latestFrame,
  onSave,
  onClose,
}: PlotConfigModalProps) {
  const [tab, setTab] = useState<'visual' | 'json'>('visual');
  const [draft, setDraft] = useState<PlotProfile>(() => JSON.parse(JSON.stringify(profile)) as PlotProfile);
  const [jsonText, setJsonText] = useState<string>(() => JSON.stringify(profile, null, 2));
  const [jsonError, setJsonError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const syncDraft = (next: PlotProfile) => {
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
      const check = validatePlotProfileJson(jsonText);
      if (!check.valid || !check.profile) {
        setJsonError(check.error || 'Fix JSON errors before switching to Visual Builder.');
        return;
      }
      setDraft(check.profile);
      setJsonError(null);
      setTab('visual');
    }
  };

  const handleJsonChange = (val: string) => {
    setJsonText(val);
    const check = validatePlotProfileJson(val);
    if (!check.valid || !check.profile) {
      setJsonError(check.error || 'Invalid JSON');
    } else {
      setJsonError(null);
      setDraft(check.profile);
    }
  };

  const handleImportFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const raw = String(reader.result ?? '');
      const check = validatePlotProfileJson(raw);
      if (!check.valid || !check.profile) {
        setJsonError(check.error || 'Imported file is not a valid Baudelaire plot profile.');
        setTab('json');
        setJsonText(raw);
      } else {
        syncDraft({ ...check.profile, id: `plot-${Date.now()}` });
      }
    };
    reader.readAsText(file);
    e.target.value = '';
  };

  const handleExportProfile = () => {
    const slug = draft.name.toLowerCase().replace(/[^a-z0-9-_]+/g, '-') || 'plot-profile';
    triggerFileDownload(`${slug}.plot.json`, JSON.stringify(draft, null, 2), 'application/json');
  };

  const handleDecoderTypeChange = (nextType: PlotDecoderConfig['type']) => {
    if (nextType === draft.decoder.type) return;
    const baseChannels = draft.decoder.channels;

    if (nextType === 'delimited') {
      const channels: DelimitedPlotChannel[] = baseChannels.map((ch, idx) => ({
        id: ch.id,
        name: ch.name,
        unit: ch.unit,
        color: ch.color,
        scale: ch.scale ?? 1,
        offset: ch.offset ?? 0,
        visible: ch.visible ?? true,
        index: idx,
      }));
      syncDraft({
        ...draft,
        decoder: { type: 'delimited', separator: 'whitespace', channels },
      });
    } else if (nextType === 'json') {
      const channels: PathPlotChannel[] = baseChannels.map((ch, idx) => ({
        id: ch.id,
        name: ch.name,
        unit: ch.unit,
        color: ch.color,
        scale: ch.scale ?? 1,
        offset: ch.offset ?? 0,
        visible: ch.visible ?? true,
        path: `$.ch${idx + 1}`,
      }));
      syncDraft({
        ...draft,
        decoder: { type: 'json', channels },
      });
    } else {
      const channels: BinaryPlotChannel[] = baseChannels.map((ch, idx) => ({
        id: ch.id,
        name: ch.name,
        unit: ch.unit,
        color: ch.color,
        scale: ch.scale ?? 1,
        offset: ch.offset ?? 0,
        visible: ch.visible ?? true,
        offsetByte: idx * 2,
        dtype: 'uint16_be',
      }));
      syncDraft({
        ...draft,
        decoder: { type: 'binary', verifyModbusCrc: false, match: [], channels },
      });
    }
  };

  const handleAddChannel = () => {
    const idx = draft.decoder.channels.length;
    const color = CHANNEL_PALETTE[idx % CHANNEL_PALETTE.length];
    const id = `ch_${Date.now().toString(36).slice(-4)}_${idx}`;

    if (draft.decoder.type === 'delimited') {
      const ch: DelimitedPlotChannel = {
        id,
        name: `Channel ${idx + 1}`,
        index: idx,
        color,
        scale: 1,
        offset: 0,
        visible: true,
      };
      syncDraft({
        ...draft,
        decoder: { ...draft.decoder, channels: [...draft.decoder.channels, ch] },
      });
    } else if (draft.decoder.type === 'json') {
      const ch: PathPlotChannel = {
        id,
        name: `Channel ${idx + 1}`,
        path: `$.ch${idx + 1}`,
        color,
        scale: 1,
        offset: 0,
        visible: true,
      };
      syncDraft({
        ...draft,
        decoder: { ...draft.decoder, channels: [...draft.decoder.channels, ch] },
      });
    } else {
      const ch: BinaryPlotChannel = {
        id,
        name: `Channel ${idx + 1}`,
        offsetByte: idx * 2,
        dtype: 'uint16_be',
        color,
        scale: 1,
        offset: 0,
        visible: true,
      };
      syncDraft({
        ...draft,
        decoder: { ...draft.decoder, channels: [...draft.decoder.channels, ch] },
      });
    }
  };

  const handleRemoveChannel = (chId: string) => {
    if (draft.decoder.channels.length <= 1) return;
    const nextChannels = draft.decoder.channels.filter((c) => c.id !== chId);
    syncDraft({
      ...draft,
      decoder: { ...draft.decoder, channels: nextChannels } as PlotDecoderConfig,
    });
  };

  // Live Preview on latest received frame
  const liveTestResult = useMemo(() => {
    if (!latestFrame || latestFrame.bytes.length === 0) {
      return { status: 'empty' as const };
    }
    let testBytes = latestFrame.bytes;
    if (draft.framing.type === 'cobs') {
      const stripped = testBytes[testBytes.length - 1] === 0 ? testBytes.slice(0, -1) : testBytes;
      const decoded = decodeCobsFrame(stripped);
      if (!decoded) return { status: 'no-match' as const, reason: 'COBS frame decode failed' };
      testBytes = decoded;
    }
    const decoded = decodeFramedPacket(testBytes, draft.decoder);
    if (!decoded) {
      return {
        status: 'no-match' as const,
        reason: 'Packet did not match decoder / CRC / match rules',
      };
    }
    return { status: 'ok' as const, values: decoded };
  }, [latestFrame, draft]);

  const matchText =
    draft.decoder.type === 'binary' && draft.decoder.match
      ? draft.decoder.match
          .map((m) => `${m.offset}:0x${m.equals.toString(16).toUpperCase().padStart(2, '0')}`)
          .join(', ')
      : '';

  const updateBinaryMatch = (raw: string) => {
    if (draft.decoder.type !== 'binary') return;
    const rules: BinaryMatchRule[] = [];
    for (const part of raw.split(',')) {
      const [offStr, valStr] = part.split(':').map((s) => s.trim());
      if (!offStr || !valStr) continue;
      const offset = parseInt(offStr, 10);
      const equals = valStr.toLowerCase().startsWith('0x')
        ? parseInt(valStr, 16)
        : parseInt(valStr, 10);
      if (Number.isInteger(offset) && offset >= 0 && Number.isInteger(equals) && equals >= 0 && equals <= 255) {
        rules.push({ offset, equals });
      }
    }
    syncDraft({
      ...draft,
      decoder: { ...draft.decoder, match: rules },
    });
  };

  const handleApply = (asNew: boolean) => {
    if (tab === 'json') {
      const check = validatePlotProfileJson(jsonText);
      if (!check.valid || !check.profile) {
        setJsonError(check.error || 'Fix JSON errors before saving.');
        return;
      }
      onSave(
        asNew ? { ...check.profile, id: `plot-${Date.now()}` } : check.profile,
        asNew
      );
      return;
    }
    onSave(
      asNew ? { ...draft, id: `plot-${Date.now()}` } : draft,
      asNew
    );
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/65 backdrop-blur-[2px] p-4">
      <div className="w-full max-w-3xl max-h-[90vh] flex flex-col rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111722] shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Plot Profile Configuration
            </h3>
            <div className="inline-flex items-center p-0.5 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700">
              <button
                type="button"
                onClick={() => handleTabChange('visual')}
                className={`px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer ${
                  tab === 'visual'
                    ? 'bg-white dark:bg-[#161E2E] text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                Visual Builder
              </button>
              <button
                type="button"
                onClick={() => handleTabChange('json')}
                className={`px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer ${
                  tab === 'json'
                    ? 'bg-white dark:bg-[#161E2E] text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                JSON Definition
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
              onClick={handleExportProfile}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              Export JSON
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close configuration"
              className="p-1.5 rounded-md text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-5">
          {tab === 'visual' ? (
            <>
              {/* Profile Identity */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">
                    Profile Name
                  </label>
                  <input
                    type="text"
                    value={draft.name}
                    onChange={(e) => syncDraft({ ...draft, name: e.target.value })}
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B0F17] px-3 py-1.5 text-xs text-slate-900 dark:text-slate-100"
                  />
                </div>
                <div className="space-y-1">
                  <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">
                    Notes / Description
                  </label>
                  <input
                    type="text"
                    value={draft.description ?? ''}
                    onChange={(e) => syncDraft({ ...draft, description: e.target.value })}
                    placeholder="Optional description of the wire format"
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B0F17] px-3 py-1.5 text-xs text-slate-900 dark:text-slate-100"
                  />
                </div>
              </div>

              {/* Stage 1 & 2: Acquisition + Framing */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-3 border-t border-slate-200 dark:border-slate-800">
                <div className="space-y-2.5">
                  <h4 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                    1. Acquisition Mode
                  </h4>
                  <select
                    value={draft.acquisition.mode}
                    onChange={(e) => {
                      const mode = e.target.value as 'stream' | 'poll';
                      if (mode === 'stream') {
                        syncDraft({ ...draft, acquisition: { mode: 'stream' } });
                      } else {
                        syncDraft({
                          ...draft,
                          acquisition: {
                            mode: 'poll',
                            intervalMs: 400,
                            tx: {
                              format: 'hex',
                              payload: '01 03 00 00 00 02',
                              appendModbusCrc: true,
                            },
                          },
                        });
                      }
                    }}
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B0F17] px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100"
                  >
                    <option value="stream">Continuous Stream (Sensor pushes data)</option>
                    <option value="poll">Periodic Poll (Request &amp; Response)</option>
                  </select>

                  {draft.acquisition.mode === 'poll' && (
                    <div className="space-y-2 pt-1">
                      <div className="flex items-center gap-2">
                        <select
                          value={draft.acquisition.tx.format}
                          onChange={(e) => {
                            if (draft.acquisition.mode !== 'poll') return;
                            syncDraft({
                              ...draft,
                              acquisition: {
                                ...draft.acquisition,
                                tx: {
                                  ...draft.acquisition.tx,
                                  format: e.target.value as 'hex' | 'ascii',
                                },
                              },
                            });
                          }}
                          className="rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B0F17] px-2 py-1 text-xs font-semibold text-slate-900 dark:text-slate-100"
                        >
                          <option value="hex">HEX</option>
                          <option value="ascii">ASCII</option>
                        </select>
                        <input
                          type="text"
                          value={draft.acquisition.tx.payload}
                          onChange={(e) => {
                            if (draft.acquisition.mode !== 'poll') return;
                            syncDraft({
                              ...draft,
                              acquisition: {
                                ...draft.acquisition,
                                tx: { ...draft.acquisition.tx, payload: e.target.value },
                              },
                            });
                          }}
                          placeholder="01 03 00 00 00 02"
                          className="flex-1 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B0F17] px-2.5 py-1 text-xs font-mono text-slate-900 dark:text-slate-100"
                        />
                      </div>

                      <div className="flex items-center justify-between gap-2 text-xs">
                        <div className="flex items-center gap-1.5">
                          <span className="text-slate-500">Every</span>
                          <input
                            type="number"
                            min={50}
                            step={50}
                            value={draft.acquisition.intervalMs}
                            onChange={(e) => {
                              if (draft.acquisition.mode !== 'poll') return;
                              syncDraft({
                                ...draft,
                                acquisition: {
                                  ...draft.acquisition,
                                  intervalMs: Math.max(50, Number(e.target.value) || 250),
                                },
                              });
                            }}
                            className="w-20 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B0F17] px-2 py-1 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100"
                          />
                          <span className="text-slate-500">ms</span>
                        </div>

                        {draft.acquisition.tx.format === 'hex' ? (
                          <label className="inline-flex items-center gap-1.5 text-slate-600 dark:text-slate-300 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={Boolean(draft.acquisition.tx.appendModbusCrc)}
                              onChange={(e) => {
                                if (draft.acquisition.mode !== 'poll') return;
                                syncDraft({
                                  ...draft,
                                  acquisition: {
                                    ...draft.acquisition,
                                    tx: {
                                      ...draft.acquisition.tx,
                                      appendModbusCrc: e.target.checked,
                                    },
                                  },
                                });
                              }}
                            />
                            + CRC-16
                          </label>
                        ) : (
                          <select
                            value={draft.acquisition.tx.lineEnding || 'cr'}
                            onChange={(e) => {
                              if (draft.acquisition.mode !== 'poll') return;
                              syncDraft({
                                ...draft,
                                acquisition: {
                                  ...draft.acquisition,
                                  tx: {
                                    ...draft.acquisition.tx,
                                    lineEnding: e.target.value as LineEndingType,
                                  },
                                },
                              });
                            }}
                            className="rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B0F17] px-2 py-1 text-xs font-mono text-slate-800 dark:text-slate-200"
                          >
                            <option value="cr">CR (\r)</option>
                            <option value="lf">LF (\n)</option>
                            <option value="crlf">CRLF (\r\n)</option>
                            <option value="none">None</option>
                          </select>
                        )}
                      </div>
                    </div>
                  )}
                </div>

                {/* Framing */}
                <div className="space-y-2.5">
                  <h4 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                    2. Packet Framing
                  </h4>
                  <select
                    value={draft.framing.type}
                    onChange={(e) => {
                      const t = e.target.value as PlotFramingConfig['type'];
                      if (t === 'delimiter') {
                        syncDraft({ ...draft, framing: { type: 'delimiter', delimiter: '\\n' } });
                      } else if (t === 'cobs') {
                        syncDraft({ ...draft, framing: { type: 'cobs' } });
                      } else if (t === 'idle_gap') {
                        syncDraft({ ...draft, framing: { type: 'idle_gap', timeoutMs: 15 } });
                      } else {
                        syncDraft({ ...draft, framing: { type: 'fixed_size', size: 8 } });
                      }
                    }}
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B0F17] px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100"
                  >
                    <option value="delimiter">Delimiter (Newline, Comma, Custom)</option>
                    <option value="idle_gap">Idle Time Gap (Modbus RTU / Binary)</option>
                    <option value="cobs">COBS (0x00 Byte-Stuffed Frame)</option>
                    <option value="fixed_size">Fixed Byte Length</option>
                  </select>

                  {draft.framing.type === 'delimiter' && (
                    <div className="flex items-center gap-2 text-xs">
                      <span className="text-slate-500">Split on:</span>
                      <input
                        type="text"
                        value={draft.framing.delimiter}
                        onChange={(e) =>
                          syncDraft({
                            ...draft,
                            framing: { type: 'delimiter', delimiter: e.target.value },
                          })
                        }
                        placeholder="\n"
                        className="w-28 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B0F17] px-2.5 py-1 text-xs font-mono text-slate-900 dark:text-slate-100"
                      />
                      <span className="text-[11px] text-slate-400">Supports \n, \r\n, \t</span>
                    </div>
                  )}

                  {draft.framing.type === 'idle_gap' && (
                    <div className="flex items-center gap-2 text-xs">
                      <span className="text-slate-500">Gap timeout:</span>
                      <input
                        type="number"
                        min={2}
                        max={2000}
                        value={draft.framing.timeoutMs}
                        onChange={(e) =>
                          syncDraft({
                            ...draft,
                            framing: { type: 'idle_gap', timeoutMs: Number(e.target.value) || 15 },
                          })
                        }
                        className="w-24 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B0F17] px-2.5 py-1 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100"
                      />
                      <span className="text-slate-500">ms</span>
                    </div>
                  )}

                  {draft.framing.type === 'fixed_size' && (
                    <div className="flex items-center gap-2 text-xs">
                      <span className="text-slate-500">Packet size:</span>
                      <input
                        type="number"
                        min={1}
                        max={1024}
                        value={draft.framing.size}
                        onChange={(e) =>
                          syncDraft({
                            ...draft,
                            framing: { type: 'fixed_size', size: Number(e.target.value) || 4 },
                          })
                        }
                        className="w-24 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B0F17] px-2.5 py-1 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100"
                      />
                      <span className="text-slate-500">bytes</span>
                    </div>
                  )}
                </div>
              </div>

              {/* Stage 3: Decoder & Channels */}
              <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-3">
                    <h4 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                      3. Payload Decoder &amp; Channels
                    </h4>
                    <select
                      value={draft.decoder.type}
                      onChange={(e) => handleDecoderTypeChange(e.target.value as PlotDecoderConfig['type'])}
                      className="rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B0F17] px-2.5 py-1 text-xs font-medium text-slate-900 dark:text-slate-100"
                    >
                      <option value="delimited">Delimited Numbers (Space / CSV)</option>
                      <option value="json">JSON Object / Array</option>
                      <option value="binary">Binary Struct / Modbus RTU</option>
                    </select>
                  </div>

                  <button
                    type="button"
                    onClick={handleAddChannel}
                    className="inline-flex items-center gap-1 text-xs font-semibold text-sky-600 dark:text-sky-400 hover:underline cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    Add Channel
                  </button>
                </div>

                {draft.decoder.type === 'delimited' && (
                  <div className="flex items-center gap-2 text-xs">
                    <span className="text-slate-500">Separator:</span>
                    <select
                      value={draft.decoder.separator}
                      onChange={(e) => {
                        if (draft.decoder.type !== 'delimited') return;
                        syncDraft({
                          ...draft,
                          decoder: {
                            ...draft.decoder,
                            separator: e.target.value as 'whitespace' | 'comma' | 'semicolon' | 'tab' | 'custom',
                          },
                        });
                      }}
                      className="rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B0F17] px-2.5 py-1 text-xs text-slate-900 dark:text-slate-100"
                    >
                      <option value="whitespace">Whitespace (Spaces / Tabs)</option>
                      <option value="comma">Comma (,)</option>
                      <option value="semicolon">Semicolon (;)</option>
                      <option value="tab">Tab (\t)</option>
                      <option value="custom">Custom</option>
                    </select>
                    {draft.decoder.separator === 'custom' && (
                      <input
                        type="text"
                        value={draft.decoder.customSeparator ?? ''}
                        onChange={(e) => {
                          if (draft.decoder.type !== 'delimited') return;
                          syncDraft({
                            ...draft,
                            decoder: { ...draft.decoder, customSeparator: e.target.value },
                          });
                        }}
                        placeholder="e.g. |"
                        className="w-20 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B0F17] px-2 py-1 text-xs font-mono"
                      />
                    )}
                  </div>
                )}

                {draft.decoder.type === 'binary' && (
                  <div className="flex flex-wrap items-center gap-4 text-xs">
                    <label className="inline-flex items-center gap-1.5 text-slate-700 dark:text-slate-300 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={Boolean(draft.decoder.verifyModbusCrc)}
                        onChange={(e) => {
                          if (draft.decoder.type !== 'binary') return;
                          syncDraft({
                            ...draft,
                            decoder: { ...draft.decoder, verifyModbusCrc: e.target.checked },
                          });
                        }}
                      />
                      Verify Modbus CRC-16
                    </label>

                    <div className="flex items-center gap-1.5 flex-1 min-w-[220px]">
                      <span className="text-slate-500 whitespace-nowrap">Match bytes (offset:val):</span>
                      <input
                        type="text"
                        defaultValue={matchText}
                        onBlur={(e) => updateBinaryMatch(e.target.value)}
                        placeholder="0:0x01, 1:0x03"
                        className="flex-1 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B0F17] px-2.5 py-1 text-xs font-mono text-slate-900 dark:text-slate-100"
                      />
                    </div>
                  </div>
                )}

                {/* Channels Table */}
                <div className="space-y-2">
                  {draft.decoder.channels.map((ch, idx) => (
                    <div
                      key={ch.id}
                      className="grid grid-cols-12 gap-2 items-center rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-[#0D131D] p-2 text-xs"
                    >
                      <div className="col-span-1 flex justify-center">
                        <input
                          type="color"
                          value={ch.color}
                          onChange={(e) => {
                            const channels = draft.decoder.channels.map((c, i) =>
                              i === idx ? { ...c, color: e.target.value } : c
                            );
                            syncDraft({ ...draft, decoder: { ...draft.decoder, channels } as PlotDecoderConfig });
                          }}
                          className="w-6 h-6 rounded border-0 bg-transparent cursor-pointer"
                        />
                      </div>

                      <div className="col-span-3">
                        <input
                          type="text"
                          value={ch.name}
                          onChange={(e) => {
                            const channels = draft.decoder.channels.map((c, i) =>
                              i === idx ? { ...c, name: e.target.value } : c
                            );
                            syncDraft({ ...draft, decoder: { ...draft.decoder, channels } as PlotDecoderConfig });
                          }}
                          placeholder="Name"
                          className="w-full rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B0F17] px-2 py-1 text-xs text-slate-900 dark:text-slate-100"
                        />
                      </div>

                      {/* Locator by decoder type */}
                      {draft.decoder.type === 'delimited' && (
                        <div className="col-span-3 flex items-center gap-1">
                          <span className="text-[11px] text-slate-400">Col</span>
                          <input
                            type="number"
                            min={0}
                            value={(ch as DelimitedPlotChannel).index}
                            onChange={(e) => {
                              const channels = (draft.decoder.channels as DelimitedPlotChannel[]).map((c, i) =>
                                i === idx ? { ...c, index: Math.max(0, Number(e.target.value) || 0) } : c
                              );
                              syncDraft({ ...draft, decoder: { ...draft.decoder, channels } as PlotDecoderConfig });
                            }}
                            className="w-full rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B0F17] px-2 py-1 text-xs font-mono tabular-nums"
                          />
                        </div>
                      )}

                      {draft.decoder.type === 'json' && (
                        <div className="col-span-3">
                          <input
                            type="text"
                            value={(ch as PathPlotChannel).path}
                            onChange={(e) => {
                              const channels = (draft.decoder.channels as PathPlotChannel[]).map((c, i) =>
                                i === idx ? { ...c, path: e.target.value } : c
                              );
                              syncDraft({ ...draft, decoder: { ...draft.decoder, channels } as PlotDecoderConfig });
                            }}
                            placeholder="$.temp"
                            className="w-full rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B0F17] px-2 py-1 text-xs font-mono"
                          />
                        </div>
                      )}

                      {draft.decoder.type === 'binary' && (
                        <div className="col-span-3 flex items-center gap-1">
                          <input
                            type="number"
                            min={0}
                            title="Byte offset"
                            value={(ch as BinaryPlotChannel).offsetByte}
                            onChange={(e) => {
                              const channels = (draft.decoder.channels as BinaryPlotChannel[]).map((c, i) =>
                                i === idx ? { ...c, offsetByte: Math.max(0, Number(e.target.value) || 0) } : c
                              );
                              syncDraft({ ...draft, decoder: { ...draft.decoder, channels } as PlotDecoderConfig });
                            }}
                            className="w-12 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B0F17] px-1.5 py-1 text-xs font-mono tabular-nums"
                          />
                          <select
                            value={(ch as BinaryPlotChannel).dtype}
                            onChange={(e) => {
                              const channels = (draft.decoder.channels as BinaryPlotChannel[]).map((c, i) =>
                                i === idx ? { ...c, dtype: e.target.value as BinaryDataType } : c
                              );
                              syncDraft({ ...draft, decoder: { ...draft.decoder, channels } as PlotDecoderConfig });
                            }}
                            className="flex-1 min-w-0 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B0F17] px-1 py-1 text-[11px] font-mono"
                          >
                            {DTYPES.map((dt) => (
                              <option key={dt} value={dt}>
                                {dt}
                              </option>
                            ))}
                          </select>
                        </div>
                      )}

                      <div className="col-span-2 flex items-center gap-1">
                        <span className="text-[11px] text-slate-400">×</span>
                        <input
                          type="number"
                          step="any"
                          title="Scale multiplier"
                          value={ch.scale ?? 1}
                          onChange={(e) => {
                            const val = parseFloat(e.target.value);
                            const channels = draft.decoder.channels.map((c, i) =>
                              i === idx ? { ...c, scale: Number.isFinite(val) ? val : 1 } : c
                            );
                            syncDraft({ ...draft, decoder: { ...draft.decoder, channels } as PlotDecoderConfig });
                          }}
                          className="w-full rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B0F17] px-2 py-1 text-xs font-mono tabular-nums"
                        />
                      </div>

                      <div className="col-span-2">
                        <input
                          type="text"
                          value={ch.unit ?? ''}
                          onChange={(e) => {
                            const channels = draft.decoder.channels.map((c, i) =>
                              i === idx ? { ...c, unit: e.target.value } : c
                            );
                            syncDraft({ ...draft, decoder: { ...draft.decoder, channels } as PlotDecoderConfig });
                          }}
                          placeholder="Unit"
                          className="w-full rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B0F17] px-2 py-1 text-xs"
                        />
                      </div>

                      <div className="col-span-1 flex justify-end">
                        <button
                          type="button"
                          onClick={() => handleRemoveChannel(ch.id)}
                          disabled={draft.decoder.channels.length <= 1}
                          aria-label="Remove channel"
                          className="p-1 text-slate-400 hover:text-rose-500 disabled:opacity-30 cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </>
          ) : (
            <div className="space-y-2">
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Edit or paste a JSON plot profile directly. Changes sync with the Visual Builder.
              </p>
              <textarea
                rows={16}
                spellCheck={false}
                value={jsonText}
                onChange={(e) => handleJsonChange(e.target.value)}
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#090D14] p-3 font-mono text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500/40"
              />
              {jsonError && <p className="text-xs text-rose-600 dark:text-rose-400">{jsonError}</p>}
            </div>
          )}

          {/* Live Test Preview against latest serial packet */}
          <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-[#0B0F17] p-3 space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-slate-700 dark:text-slate-200">
                Live Test on Latest Frame
              </span>
              {latestFrame && (
                <span className="font-mono text-[11px] text-slate-400 truncate max-w-md">
                  {draft.decoder.type === 'binary'
                    ? formatHexBytes(latestFrame.bytes)
                    : formatAsciiPrintable(latestFrame.bytes)}
                </span>
              )}
            </div>

            {liveTestResult.status === 'empty' ? (
              <p className="text-[11px] text-slate-500">
                No incoming serial frames captured yet. Connect a port to preview live decoding.
              </p>
            ) : liveTestResult.status === 'no-match' ? (
              <p className="text-[11px] text-amber-600 dark:text-amber-400">
                {liveTestResult.reason}
              </p>
            ) : (
              <div className="flex flex-wrap gap-4 text-xs font-mono tabular-nums">
                {draft.decoder.channels.map((ch) => {
                  const val = liveTestResult.values[ch.id];
                  return (
                    <div key={ch.id} className="flex items-center gap-1.5">
                      <span
                        className="w-2.5 h-2.5 rounded-xs inline-block"
                        style={{ backgroundColor: ch.color }}
                      />
                      <span className="text-slate-500 dark:text-slate-400 font-sans">{ch.name}:</span>
                      <span className="font-semibold text-slate-900 dark:text-slate-100">
                        {val !== undefined ? val.toFixed(3).replace(/\.?0+$/, '') : '—'}
                      </span>
                      {ch.unit && <span className="text-slate-400">{ch.unit}</span>}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 border-t border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-[#0E131E] flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => handleApply(true)}
            className="px-4 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] text-xs font-semibold text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
          >
            Save as New Profile
          </button>
          <button
            type="button"
            onClick={() => handleApply(false)}
            className="px-4 py-2 rounded-lg bg-sky-600 hover:bg-sky-700 text-white text-xs font-semibold cursor-pointer"
          >
            Apply Profile
          </button>
        </div>
      </div>
    </div>
  );
}
