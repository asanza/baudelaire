import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Download,
  Eraser,
  Pause,
  Play,
  SlidersHorizontal,
  Sparkles,
} from 'lucide-react';
import type { PlotProfile, PlotSamplePoint, PlotXAxisMode } from '../types/plotter';
import { formatTimestamp, triggerFileDownload } from '../utils/serialProtocol';

interface PlotterViewportProps {
  profiles: PlotProfile[];
  activeProfile: PlotProfile;
  samples: PlotSamplePoint[];
  xAxisMode: PlotXAxisMode;
  sampleWindow: number;
  timeWindowSec: number;
  paused: boolean;
  isConnected: boolean;
  passiveMode: boolean;
  darkMode: boolean;
  onSelectProfile: (profileId: string) => void;
  onOpenConfig: () => void;
  onAutoDetect: () => void;
  onSetXAxisMode: (mode: PlotXAxisMode) => void;
  onSetSampleWindow: (count: number) => void;
  onSetTimeWindowSec: (sec: number) => void;
  onTogglePause: () => void;
  onToggleChannelVisible: (channelId: string) => void;
  onClearPlot: () => void;
  onConnectClick: () => void;
}

export function PlotterViewport({
  profiles,
  activeProfile,
  samples,
  xAxisMode,
  sampleWindow,
  timeWindowSec,
  paused,
  isConnected,
  passiveMode,
  darkMode,
  onSelectProfile,
  onOpenConfig,
  onAutoDetect,
  onSetXAxisMode,
  onSetSampleWindow,
  onSetTimeWindowSec,
  onTogglePause,
  onToggleChannelVisible,
  onClearPlot,
  onConnectClick,
}: PlotterViewportProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [canvasSize, setCanvasSize] = useState({ width: 800, height: 400 });
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);

  const visibleSamples = useMemo(() => {
    if (samples.length === 0) return [];
    if (xAxisMode === 'samples') {
      return samples.slice(-sampleWindow);
    }
    const latestTs = samples[samples.length - 1].timestamp;
    const cutoff = latestTs - timeWindowSec * 1000;
    return samples.filter((s) => s.timestamp >= cutoff);
  }, [samples, xAxisMode, sampleWindow, timeWindowSec]);

  const channels = activeProfile.decoder.channels;

  // Channel stats over visible window
  const channelStats = useMemo(() => {
    const stats: Record<string, { current: number | null; min: number | null; max: number | null }> = {};
    for (const ch of channels) {
      let min: number | null = null;
      let max: number | null = null;
      let current: number | null = null;
      for (const pt of visibleSamples) {
        const val = pt.values[ch.id];
        if (val !== undefined && Number.isFinite(val)) {
          current = val;
          if (min === null || val < min) min = val;
          if (max === null || val > max) max = val;
        }
      }
      stats[ch.id] = { current, min, max };
    }
    return stats;
  }, [channels, visibleSamples]);

  // Observe container size for crisp HiDPI canvas rendering
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        if (width > 0 && height > 0) {
          setCanvasSize({ width: Math.floor(width), height: Math.floor(height) });
        }
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Draw Canvas Chart
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = window.devicePixelRatio || 1;
    const { width, height } = canvasSize;
    canvas.width = width * dpr;
    canvas.height = height * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const padLeft = 60;
    const padRight = 20;
    const padTop = 20;
    const padBottom = 32;
    const plotW = Math.max(40, width - padLeft - padRight);
    const plotH = Math.max(40, height - padTop - padBottom);

    ctx.clearRect(0, 0, width, height);

    const gridColor = darkMode ? 'rgba(148, 163, 184, 0.12)' : 'rgba(15, 23, 42, 0.08)';
    const textColor = darkMode ? '#94a3b8' : '#64748b';
    const crosshairColor = darkMode ? 'rgba(226, 232, 240, 0.3)' : 'rgba(15, 23, 42, 0.25)';

    // Compute Y min/max across visible channels
    let yMin = Infinity;
    let yMax = -Infinity;
    for (const ch of channels) {
      if (ch.visible === false) continue;
      for (const pt of visibleSamples) {
        const v = pt.values[ch.id];
        if (v !== undefined && Number.isFinite(v)) {
          if (v < yMin) yMin = v;
          if (v > yMax) yMax = v;
        }
      }
    }

    if (!Number.isFinite(yMin) || !Number.isFinite(yMax)) {
      yMin = 0;
      yMax = 10;
    } else if (Math.abs(yMax - yMin) < 1e-6) {
      yMin -= 1;
      yMax += 1;
    } else {
      const margin = (yMax - yMin) * 0.1;
      yMin -= margin;
      yMax += margin;
    }

    const yToPx = (val: number) => padTop + plotH - ((val - yMin) / (yMax - yMin)) * plotH;

    // Horizontal Y grid & labels
    ctx.font = '11px "JetBrains Mono", monospace';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    const yTicks = 5;
    for (let i = 0; i <= yTicks; i++) {
      const frac = i / yTicks;
      const val = yMin + (yMax - yMin) * (1 - frac);
      const y = padTop + plotH * frac;
      ctx.strokeStyle = gridColor;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(padLeft, y);
      ctx.lineTo(padLeft + plotW, y);
      ctx.stroke();

      ctx.fillStyle = textColor;
      const label = Math.abs(val) >= 100 ? val.toFixed(0) : val.toFixed(2).replace(/\.?0+$/, '');
      ctx.fillText(label, padLeft - 8, y);
    }

    if (visibleSamples.length === 0) return;

    const latestTs = visibleSamples[visibleSamples.length - 1].timestamp;
    const minTs = xAxisMode === 'time' ? latestTs - timeWindowSec * 1000 : visibleSamples[0].timestamp;

    const xToPx = (pt: PlotSamplePoint, idx: number) => {
      if (xAxisMode === 'samples') {
        if (visibleSamples.length === 1) return padLeft + plotW;
        return padLeft + (idx / (visibleSamples.length - 1)) * plotW;
      }
      const span = Math.max(1, timeWindowSec * 1000);
      return padLeft + ((pt.timestamp - minTs) / span) * plotW;
    };

    // Vertical X grid & labels
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    const xTicks = 5;
    for (let i = 0; i <= xTicks; i++) {
      const frac = i / xTicks;
      const x = padLeft + plotW * frac;
      ctx.strokeStyle = gridColor;
      ctx.beginPath();
      ctx.moveTo(x, padTop);
      ctx.lineTo(x, padTop + plotH);
      ctx.stroke();

      ctx.fillStyle = textColor;
      if (xAxisMode === 'samples') {
        const sIdx = Math.round(frac * (visibleSamples.length - 1));
        const sampleNum = visibleSamples[sIdx]?.sampleIndex ?? 0;
        ctx.fillText(`#${sampleNum}`, x, padTop + plotH + 8);
      } else {
        const secAgo = ((1 - frac) * timeWindowSec).toFixed(0);
        ctx.fillText(secAgo === '0' ? 'now' : `-${secAgo}s`, x, padTop + plotH + 8);
      }
    }

    // Plot each visible channel
    for (const ch of channels) {
      if (ch.visible === false) continue;
      ctx.strokeStyle = ch.color;
      ctx.lineWidth = 1.75;
      ctx.lineJoin = 'round';
      ctx.beginPath();
      let started = false;
      visibleSamples.forEach((pt, idx) => {
        const val = pt.values[ch.id];
        if (val === undefined || !Number.isFinite(val)) {
          started = false;
          return;
        }
        const x = xToPx(pt, idx);
        const y = yToPx(val);
        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else {
          ctx.lineTo(x, y);
        }
      });
      ctx.stroke();
    }

    // Hover crosshair + dots
    if (hoverIndex !== null && hoverIndex >= 0 && hoverIndex < visibleSamples.length) {
      const pt = visibleSamples[hoverIndex];
      const hx = xToPx(pt, hoverIndex);
      ctx.strokeStyle = crosshairColor;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(hx, padTop);
      ctx.lineTo(hx, padTop + plotH);
      ctx.stroke();
      ctx.setLineDash([]);

      for (const ch of channels) {
        if (ch.visible === false) continue;
        const v = pt.values[ch.id];
        if (v === undefined) continue;
        const hy = yToPx(v);
        ctx.fillStyle = ch.color;
        ctx.beginPath();
        ctx.arc(hx, hy, 3.5, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }, [canvasSize, visibleSamples, channels, xAxisMode, timeWindowSec, darkMode, hoverIndex]);

  const handleMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (visibleSamples.length === 0 || !canvasRef.current) return;
    const rect = canvasRef.current.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const padLeft = 60;
    const padRight = 20;
    const plotW = Math.max(40, rect.width - padLeft - padRight);
    const frac = Math.min(1, Math.max(0, (x - padLeft) / plotW));

    if (xAxisMode === 'samples') {
      setHoverIndex(Math.round(frac * (visibleSamples.length - 1)));
    } else {
      const latestTs = visibleSamples[visibleSamples.length - 1].timestamp;
      const targetTs = latestTs - (1 - frac) * timeWindowSec * 1000;
      let bestIdx = 0;
      let bestDist = Infinity;
      visibleSamples.forEach((pt, idx) => {
        const d = Math.abs(pt.timestamp - targetTs);
        if (d < bestDist) {
          bestDist = d;
          bestIdx = idx;
        }
      });
      setHoverIndex(bestIdx);
    }
  };

  const handleExportCsv = () => {
    if (samples.length === 0) return;
    const headers = ['Sample', 'Timestamp', ...channels.map((c) => `${c.name}${c.unit ? ` (${c.unit})` : ''}`)];
    const rows = samples.map((pt) => [
      pt.sampleIndex,
      formatTimestamp(pt.timestamp),
      ...channels.map((c) => (pt.values[c.id] !== undefined ? pt.values[c.id] : '')),
    ]);
    const csv = [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
    triggerFileDownload(`baudelaire-plot-${Date.now()}.csv`, csv, 'text/csv;charset=utf-8');
  };

  const hoveredPoint =
    hoverIndex !== null && hoverIndex >= 0 && hoverIndex < visibleSamples.length
      ? visibleSamples[hoverIndex]
      : null;

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-white dark:bg-[#0B0F17]">
      {/* Plotter Control Strip */}
      <div className="px-4 py-2 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0B0F17] flex flex-wrap items-center justify-between gap-2 text-xs">
        {/* Left: Profile Selector + Config + Auto-Detect */}
        <div className="flex items-center gap-2 flex-wrap">
          <select
            value={activeProfile.id}
            onChange={(e) => onSelectProfile(e.target.value)}
            aria-label="Plot profile"
            className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-2.5 py-1.5 text-xs font-medium text-slate-900 dark:text-slate-100 max-w-[240px]"
          >
            {profiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>

          <button
            type="button"
            onClick={onOpenConfig}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap"
          >
            <SlidersHorizontal className="w-3.5 h-3.5" />
            Configure / JSON
          </button>

          <button
            type="button"
            onClick={onAutoDetect}
            title="Detect stream format from recently received serial frames"
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] text-xs font-medium text-sky-600 dark:text-sky-400 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap"
          >
            <Sparkles className="w-3.5 h-3.5" />
            Auto-Detect
          </button>

          {activeProfile.acquisition.mode === 'poll' && (
            <span className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
              {passiveMode
                ? 'Polling paused (Passive Mode)'
                : `Polling every ${activeProfile.acquisition.intervalMs}ms`}
            </span>
          )}
        </div>

        {/* Right: X-Axis Mode + Window + Pause + Export + Clear */}
        <div className="flex items-center gap-2 flex-wrap">
          <div className="inline-flex items-center p-0.5 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700">
            <button
              type="button"
              onClick={() => onSetXAxisMode('samples')}
              className={`px-2.5 py-1 rounded-md text-[11px] font-medium cursor-pointer ${
                xAxisMode === 'samples'
                  ? 'bg-white dark:bg-[#161E2E] text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-500 dark:text-slate-400'
              }`}
            >
              Samples
            </button>
            <button
              type="button"
              onClick={() => onSetXAxisMode('time')}
              className={`px-2.5 py-1 rounded-md text-[11px] font-medium cursor-pointer ${
                xAxisMode === 'time'
                  ? 'bg-white dark:bg-[#161E2E] text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-500 dark:text-slate-400'
              }`}
            >
              Time Window
            </button>
          </div>

          {xAxisMode === 'samples' ? (
            <select
              value={sampleWindow}
              onChange={(e) => onSetSampleWindow(Number(e.target.value))}
              aria-label="Sample window size"
              className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-2 py-1 text-[11px] font-mono tabular-nums text-slate-700 dark:text-slate-200"
            >
              <option value={100}>100 pts</option>
              <option value={250}>250 pts</option>
              <option value={500}>500 pts</option>
              <option value={2000}>2000 pts</option>
            </select>
          ) : (
            <select
              value={timeWindowSec}
              onChange={(e) => onSetTimeWindowSec(Number(e.target.value))}
              aria-label="Rolling time window"
              className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] px-2 py-1 text-[11px] font-mono tabular-nums text-slate-700 dark:text-slate-200"
            >
              <option value={10}>10s</option>
              <option value={30}>30s</option>
              <option value={60}>60s</option>
              <option value={180}>3m</option>
            </select>
          )}

          <button
            type="button"
            onClick={onTogglePause}
            className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border text-[11px] font-medium cursor-pointer ${
              paused
                ? 'border-amber-500/60 bg-amber-50 dark:bg-amber-950/35 text-amber-700 dark:text-amber-300'
                : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] text-slate-700 dark:text-slate-200'
            }`}
          >
            {paused ? <Play className="w-3 h-3" /> : <Pause className="w-3 h-3" />}
            {paused ? 'Resume' : 'Pause'}
          </button>

          <button
            type="button"
            onClick={handleExportCsv}
            disabled={samples.length === 0}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] text-[11px] font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-45"
          >
            <Download className="w-3 h-3" />
            CSV
          </button>

          <button
            type="button"
            onClick={onClearPlot}
            title="Clear plotted samples"
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] text-[11px] font-medium text-slate-600 dark:text-slate-300 hover:text-rose-600 cursor-pointer"
          >
            <Eraser className="w-3 h-3" />
            Clear
          </button>
        </div>
      </div>

      {/* Canvas Area */}
      <div ref={containerRef} className="flex-1 min-h-0 relative">
        <canvas
          ref={canvasRef}
          onMouseMove={handleMouseMove}
          onMouseLeave={() => setHoverIndex(null)}
          className="w-full h-full block"
        />

        {/* Hover Readout */}
        {hoveredPoint && (
          <div className="pointer-events-none absolute top-3 right-5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white/95 dark:bg-[#111722]/95 px-3 py-2 text-[11px] font-mono tabular-nums shadow-sm space-y-1">
            <div className="text-slate-500 dark:text-slate-400">
              #{hoveredPoint.sampleIndex} · {formatTimestamp(hoveredPoint.timestamp)}
            </div>
            {channels.map((ch) => {
              if (ch.visible === false) return null;
              const v = hoveredPoint.values[ch.id];
              return (
                <div key={ch.id} className="flex items-center justify-between gap-4">
                  <span className="flex items-center gap-1.5 text-slate-700 dark:text-slate-200 font-sans">
                    <span className="w-2 h-2 rounded-xs inline-block" style={{ backgroundColor: ch.color }} />
                    {ch.name}
                  </span>
                  <span className="font-semibold text-slate-900 dark:text-slate-100">
                    {v !== undefined ? v.toFixed(3).replace(/\.?0+$/, '') : '—'}
                    {ch.unit ? ` ${ch.unit}` : ''}
                  </span>
                </div>
              );
            })}
          </div>
        )}

        {/* Empty State */}
        {visibleSamples.length === 0 && (
          <div className="absolute inset-0 flex flex-col items-center justify-center p-8 text-center pointer-events-none">
            <Activity className="w-8 h-8 text-slate-300 dark:text-slate-700 mb-3" />
            <p className="text-sm font-medium text-slate-700 dark:text-slate-200">
              {isConnected ? 'Waiting for matching telemetry frames' : 'Connect a serial port to plot telemetry'}
            </p>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 max-w-md">
              {isConnected
                ? `Active profile "${activeProfile.name}" is listening. Click Auto-Detect or Configure / JSON to match your incoming data format.`
                : 'Select the 3-Ch Sensor Stream or RS-485 Field Bus simulator (or pair a USB device) to stream live waveforms.'}
            </p>
            {!isConnected && (
              <button
                type="button"
                onClick={onConnectClick}
                className="pointer-events-auto mt-4 px-4 py-2 rounded-lg bg-sky-600 hover:bg-sky-700 text-white text-xs font-semibold cursor-pointer"
              >
                Connect Port
              </button>
            )}
          </div>
        )}
      </div>

      {/* Channel Telemetry Legend Strip */}
      <div className="border-t border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-[#0E131E] px-4 py-2.5 flex flex-wrap items-center gap-4 text-xs">
        {channels.map((ch) => {
          const stat = channelStats[ch.id];
          const isVisible = ch.visible !== false;
          return (
            <button
              key={ch.id}
              type="button"
              onClick={() => onToggleChannelVisible(ch.id)}
              className={`flex items-center gap-2.5 px-3 py-1.5 rounded-lg border transition-colors cursor-pointer ${
                isVisible
                  ? 'border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27]'
                  : 'border-slate-200/60 dark:border-slate-800 bg-transparent opacity-50'
              }`}
            >
              <span className="w-2.5 h-2.5 rounded-xs shrink-0" style={{ backgroundColor: ch.color }} />
              <span className="font-medium text-slate-800 dark:text-slate-200">{ch.name}</span>
              <span className="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100">
                {stat?.current !== null && stat?.current !== undefined
                  ? stat.current.toFixed(2).replace(/\.?0+$/, '')
                  : '—'}
                {ch.unit ? ` ${ch.unit}` : ''}
              </span>
              {stat?.min !== null && stat?.max !== null && (
                <span className="font-mono tabular-nums text-[11px] text-slate-400 dark:text-slate-500">
                  [{stat.min.toFixed(1)} .. {stat.max.toFixed(1)}]
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}
