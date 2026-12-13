export type SecurityCheckStatus = 'PASS' | 'FAIL' | 'WARN' | 'MANUAL';

export type SecurityOverallVerdict =
  | 'PASS'
  | 'PASS_WITH_COMPENSATING_CONTROLS'
  | 'FAIL';

export interface SecurityTestCaseResult {
  id: string;
  crId: string;
  frTitle: string;
  name: string;
  description: string;
  status: SecurityCheckStatus;
  durationMs: number;
  framesSent: number;
  probeTarget: string;
  txHex?: string;
  rxHex?: string;
  finding: string;
  remediation: string;
}

export interface Iec62443OutOfScopeItem {
  crId: string;
  title: string;
  reason: string;
}

export interface AuditDurationEstimate {
  totalSteps: number;
  totalFramesEstimated: number;
  typicalSeconds: number;
  worstCaseSeconds: number;
  t35Ms: number;
  exceeds60sWarning: boolean;
}

export interface Iec62443AuditReport {
  reportId: string;
  generatedAt: number;
  durationMs: number;
  totalFramesSent: number;
  standard: 'IEC 62443-4-2 (SL-1)';
  deviceName: string;
  mapId: string;
  slaveId: number;
  portLabel: string;
  serialParams: string;
  mappedPointsCount: number;
  overallVerdict: SecurityOverallVerdict;
  summary: {
    passed: number;
    failed: number;
    warnings: number;
    manual: number;
    totalAutomated: number;
  };
  results: SecurityTestCaseResult[];
  outOfScopeNotes: Iec62443OutOfScopeItem[];
}

export type SimulatorSecurityProfile = 'unprotected' | 'hardened';
