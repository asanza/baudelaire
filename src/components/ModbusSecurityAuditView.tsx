import {
  AlertTriangle,
  CheckCircle2,
  FileDown,
  Lock,
  Printer,
  ShieldAlert,
  ShieldCheck,
  Square,
  XCircle,
} from 'lucide-react';
import type { ModbusRegisterMap } from '../types/modbus';
import type {
  Iec62443AuditReport,
  SecurityCheckStatus,
  SimulatorSecurityProfile,
} from '../types/modbusSecurity';
import { exportIec62443PdfReport } from '../utils/modbusSecurityPdf';

export interface AuditProgressState {
  completed: number;
  total: number;
  currentName: string;
}

interface ModbusSecurityAuditViewProps {
  activeMap: ModbusRegisterMap;
  isConnected: boolean;
  passiveMode: boolean;
  isRunning: boolean;
  progress: AuditProgressState | null;
  report: Iec62443AuditReport | null;
  errorMessage: string | null;
  isModbusSimulatorActive: boolean;
  simSecurityProfile: SimulatorSecurityProfile;
  onChangeSimSecurityProfile: (profile: SimulatorSecurityProfile) => void;
  onRunAudit: () => void;
  onAbortAudit: () => void;
  onConnectClick: () => void;
}

const STATUS_BADGE: Record<SecurityCheckStatus, string> = {
  PASS: 'bg-emerald-100 text-emerald-800 border-emerald-300 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800',
  FAIL: 'bg-rose-100 text-rose-800 border-rose-300 dark:bg-rose-950/60 dark:text-rose-300 dark:border-rose-800',
  WARN: 'bg-amber-100 text-amber-800 border-amber-300 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800',
  MANUAL:
    'bg-slate-100 text-slate-700 border-slate-300 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700',
};

function StatusIcon({ status }: { status: SecurityCheckStatus }) {
  if (status === 'PASS') return <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />;
  if (status === 'FAIL') return <XCircle className="w-3.5 h-3.5 text-rose-600 dark:text-rose-400 shrink-0" />;
  if (status === 'WARN') return <AlertTriangle className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0" />;
  return <Lock className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400 shrink-0" />;
}

export function ModbusSecurityAuditView({
  activeMap,
  isConnected,
  passiveMode,
  isRunning,
  progress,
  report,
  errorMessage,
  isModbusSimulatorActive,
  simSecurityProfile,
  onChangeSimSecurityProfile,
  onRunAudit,
  onAbortAudit,
  onConnectClick,
}: ModbusSecurityAuditViewProps) {
  const verdictMeta =
    report?.overallVerdict === 'PASS'
      ? {
          title: 'PASS — IEC 62443-4-2 SL-1 COMPLIANT',
          box: 'border-emerald-500/40 bg-emerald-50/90 text-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-200',
          icon: <ShieldCheck className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0" />,
        }
      : report?.overallVerdict === 'PASS_WITH_COMPENSATING_CONTROLS'
        ? {
            title: 'PASS WITH COMPENSATING CONTROLS (IEC 62443-4-2 SL-1)',
            box: 'border-amber-500/40 bg-amber-50/90 text-amber-900 dark:bg-amber-950/40 dark:text-amber-200',
            icon: <AlertTriangle className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0" />,
          }
        : {
            title: 'FAIL — NON-COMPLIANT UNDER IEC 62443-4-2 SL-1',
            box: 'border-rose-500/40 bg-rose-50/90 text-rose-900 dark:bg-rose-950/40 dark:text-rose-200',
            icon: <ShieldAlert className="w-5 h-5 text-rose-600 dark:text-rose-400 shrink-0" />,
          };

  const progressPct =
    progress && progress.total > 0
      ? Math.min(100, Math.round((progress.completed / progress.total) * 100))
      : 0;

  return (
    <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4 bg-white dark:bg-[#0B0F17]">
      {/* Control Strip (Hidden on Print) */}
      <div className="no-print rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-[#0E131E] p-4 space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-sky-600 dark:text-sky-400" />
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                IEC 62443-4-2 SL-1 Active Security Assessment
              </h2>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400 max-w-2xl">
              Executes active read, malformed-PDU, bounds, read-only enforcement, authorization
              write/restore, broadcast, and burst resilience tests against{' '}
              <span className="font-medium text-slate-700 dark:text-slate-200">
                {activeMap.name}
              </span>{' '}
              (Slave {activeMap.slaveId} · {activeMap.entries.length} mapped points).
            </p>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            {isModbusSimulatorActive && (
              <div className="inline-flex items-center rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] p-0.5 text-[11px]">
                <span className="px-2 text-slate-500 dark:text-slate-400 font-medium">
                  Sim Profile:
                </span>
                <button
                  type="button"
                  disabled={isRunning}
                  onClick={() => onChangeSimSecurityProfile('unprotected')}
                  className={`px-2 py-1 rounded font-medium transition-colors cursor-pointer disabled:opacity-50 ${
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
                  className={`px-2 py-1 rounded font-medium transition-colors cursor-pointer disabled:opacity-50 ${
                    simSecurityProfile === 'hardened'
                      ? 'bg-emerald-600 text-white'
                      : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  Hardened (SL-1)
                </button>
              </div>
            )}

            {isRunning ? (
              <button
                type="button"
                onClick={onAbortAudit}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold cursor-pointer"
              >
                <Square className="w-3.5 h-3.5 fill-current" />
                Abort Audit
              </button>
            ) : (
              <button
                type="button"
                disabled={!isConnected || passiveMode}
                onClick={onRunAudit}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-700 text-white text-xs font-semibold cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
              >
                <ShieldCheck className="w-3.5 h-3.5" />
                Run IEC 62443-4-2 SL-1 Audit
              </button>
            )}
          </div>
        </div>

        {/* Active Write Notice + Connection Warnings */}
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] rounded-md border border-amber-500/30 bg-amber-50/70 dark:bg-amber-950/25 px-3 py-2 text-amber-800 dark:text-amber-300">
          <span>
            Active Write Mode: Sends live Modbus RTU read/write/restore probes, malformed PDUs, and
            a 12-frame burst test. Ensure the target equipment is in a safe bench/commissioning state.
          </span>
          {!isConnected && (
            <button
              type="button"
              onClick={onConnectClick}
              className="px-2.5 py-1 rounded bg-sky-600 hover:bg-sky-700 text-white font-semibold cursor-pointer shrink-0"
            >
              Connect Port
            </button>
          )}
        </div>

        {passiveMode && (
          <div className="text-xs text-rose-700 dark:text-rose-300 flex items-center gap-2">
            <Lock className="w-3.5 h-3.5 shrink-0" />
            Disable Passive RS-485 Listen mode to transmit active SL-1 verification probes.
          </div>
        )}

        {errorMessage && (
          <div className="text-xs text-rose-600 dark:text-rose-400 font-medium">
            {errorMessage}
          </div>
        )}

        {isRunning && progress && (
          <div className="space-y-1.5 pt-1">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-slate-700 dark:text-slate-200">
                Running: {progress.currentName}
              </span>
              <span className="font-mono tabular-nums text-slate-500 dark:text-slate-400">
                {progress.completed} / {progress.total} ({progressPct}%)
              </span>
            </div>
            <div className="h-2 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
              <div
                className="h-full bg-sky-600 transition-all duration-200"
                style={{ width: `${progressPct}%` }}
              />
            </div>
          </div>
        )}
      </div>

      {/* Empty State Before First Run */}
      {!report && !isRunning && (
        <div className="no-print rounded-lg border border-dashed border-slate-300 dark:border-slate-800 p-8 text-center space-y-2">
          <div className="text-sm font-medium text-slate-700 dark:text-slate-200">
            No IEC 62443-4-2 SL-1 audit report generated yet
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400 max-w-lg mx-auto">
            Upload or select your device Modbus register map, connect to the target port (or use the
            dev Power Monitor simulator), and run the audit to generate a verifiable PASS / FAIL PDF
            report.
          </p>
        </div>
      )}

      {/* Report Action Bar + Formal Report Body */}
      {report && (
        <div className="space-y-4">
          <div className="no-print flex items-center justify-between gap-3">
            <div className="text-xs text-slate-500 dark:text-slate-400 font-mono">
              Report {report.reportId} · {new Date(report.generatedAt).toLocaleString()}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => window.print()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131A27] text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <Printer className="w-3.5 h-3.5" />
                Print Report
              </button>
              <button
                type="button"
                onClick={() => exportIec62443PdfReport(report)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-900 dark:bg-sky-600 hover:bg-slate-800 dark:hover:bg-sky-700 text-white text-xs font-semibold cursor-pointer"
              >
                <FileDown className="w-3.5 h-3.5" />
                Download Formal PDF
              </button>
            </div>
          </div>

          <div
            id="iec62443-printable-report"
            className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0E131E] p-5 space-y-5"
          >
            {/* Formal Title & Metadata */}
            <div className="border-b border-slate-200 dark:border-slate-800 pb-4 flex flex-wrap items-start justify-between gap-4">
              <div>
                <div className="text-[11px] font-mono uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  Formal Compliance Test Record · {report.standard}
                </div>
                <h3 className="text-base font-bold text-slate-900 dark:text-slate-100 mt-0.5">
                  {report.deviceName}
                </h3>
                <div className="text-xs text-slate-500 dark:text-slate-400 mt-1 font-mono">
                  Report ID: {report.reportId} · Generated: {new Date(report.generatedAt).toLocaleString()}
                </div>
              </div>

              <div className="grid grid-cols-4 gap-2 text-center font-mono">
                <div className="px-3 py-1.5 rounded border border-emerald-500/30 bg-emerald-50/60 dark:bg-emerald-950/30">
                  <div className="text-sm font-bold text-emerald-700 dark:text-emerald-300 tabular-nums">
                    {report.summary.passed}
                  </div>
                  <div className="text-[10px] text-emerald-700/80 dark:text-emerald-400">PASS</div>
                </div>
                <div className="px-3 py-1.5 rounded border border-rose-500/30 bg-rose-50/60 dark:bg-rose-950/30">
                  <div className="text-sm font-bold text-rose-700 dark:text-rose-300 tabular-nums">
                    {report.summary.failed}
                  </div>
                  <div className="text-[10px] text-rose-700/80 dark:text-rose-400">FAIL</div>
                </div>
                <div className="px-3 py-1.5 rounded border border-amber-500/30 bg-amber-50/60 dark:bg-amber-950/30">
                  <div className="text-sm font-bold text-amber-700 dark:text-amber-300 tabular-nums">
                    {report.summary.warnings}
                  </div>
                  <div className="text-[10px] text-amber-700/80 dark:text-amber-400">WARN</div>
                </div>
                <div className="px-3 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-900/50">
                  <div className="text-sm font-bold text-slate-700 dark:text-slate-200 tabular-nums">
                    {report.summary.manual}
                  </div>
                  <div className="text-[10px] text-slate-500 dark:text-slate-400">MANUAL</div>
                </div>
              </div>
            </div>

            {/* Verdict Banner */}
            <div className={`rounded-lg border px-4 py-3 flex items-center gap-3 ${verdictMeta.box}`}>
              {verdictMeta.icon}
              <div>
                <div className="text-xs font-bold tracking-wide">{verdictMeta.title}</div>
                <div className="text-[11px] opacity-90 mt-0.5">
                  Port: {report.portLabel} · {report.serialParams} · Slave ID {report.slaveId} ·{' '}
                  {report.mappedPointsCount} register/coil points audited
                </div>
              </div>
            </div>

            {/* Section 1: Automated Findings */}
            <div className="space-y-2.5">
              <h4 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                1. Automated Verification Results ({report.results.length} Checks)
              </h4>

              <div className="space-y-2">
                {report.results.map((item) => (
                  <div
                    key={item.id}
                    className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/40 dark:bg-[#0B0F17] p-3 space-y-1.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <StatusIcon status={item.status} />
                        <span className="font-mono text-xs font-bold text-slate-800 dark:text-slate-100">
                          {item.crId}
                        </span>
                        <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                          {item.name}
                        </span>
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="text-[11px] font-mono text-slate-400 tabular-nums">
                          {item.durationMs} ms
                        </span>
                        <span
                          className={`px-2 py-0.5 rounded border text-[10px] font-bold font-mono ${STATUS_BADGE[item.status]}`}
                        >
                          {item.status}
                        </span>
                      </div>
                    </div>

                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                      {item.frTitle} · Target: <span className="font-mono">{item.probeTarget}</span>
                    </div>

                    <div className="text-xs text-slate-800 dark:text-slate-200">{item.finding}</div>

                    {(item.txHex || item.rxHex) && (
                      <div className="rounded bg-slate-100/80 dark:bg-[#131A27] px-2.5 py-1.5 font-mono text-[10px] text-slate-600 dark:text-slate-400 space-y-0.5 break-all">
                        {item.txHex && (
                          <div>
                            <span className="font-semibold text-slate-700 dark:text-slate-300">
                              TX:
                            </span>{' '}
                            {item.txHex}
                          </div>
                        )}
                        {item.rxHex && (
                          <div>
                            <span className="font-semibold text-slate-700 dark:text-slate-300">
                              RX:
                            </span>{' '}
                            {item.rxHex}
                          </div>
                        )}
                      </div>
                    )}

                    <div className="text-[11px] text-slate-600 dark:text-slate-400">
                      <span className="font-semibold text-slate-700 dark:text-slate-300">
                        Remediation / Note:
                      </span>{' '}
                      {item.remediation}
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Section 2: Manual / Non-Wire Scope */}
            <div className="space-y-2 pt-1">
              <h4 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                2. Non-Wire / Manual SL-1 Verification Scope
              </h4>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
                {report.outOfScopeNotes.map((note) => (
                  <div
                    key={note.crId}
                    className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/40 dark:bg-[#0B0F17] p-3 space-y-1"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-xs font-bold text-slate-800 dark:text-slate-200">
                        {note.crId}
                      </span>
                      <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-200/80 dark:bg-slate-800 text-slate-600 dark:text-slate-400">
                        MANUAL
                      </span>
                    </div>
                    <div className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                      {note.title}
                    </div>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                      {note.reason}
                    </p>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
