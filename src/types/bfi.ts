export type BfiModeId =
  | 'timing_profile'
  | 'intra_frame_gap'
  | 'turnaround_collide'
  | 'uart_bit_faults'
  | 'line_saturation'
  | 'fuzz_sweep'
  | 'bus_short'
  | 'batch_replay';

export type BfiAuditIntensity = 'quick' | 'standard' | 'deep';

export interface BfiHelloResponse {
  bfi: string;
  ok: boolean;
  board: string;
  fw: string;
  mcu?: string;
  uid?: string;
  features: string[];
}

export interface BfiPinCheckResult {
  event: 'pin_check';
  ok: boolean;
  rx_idle_high: boolean;
  de_toggle_ok: boolean;
  cpu_mhz?: number;
}

export interface BfiSampleEvent {
  event: 'sample';
  idx: number;
  status: 'ok' | 'timeout' | 'crc_error' | 'exception';
  turnaround_us: number;
  frame_us: number;
  rx_len: number;
  rx_hex?: string;
}

export interface BfiProgressEvent {
  event: 'progress';
  done: number;
  total: number;
}

export interface BfiGapStepResult {
  gap_us: number;
  outcome: 'accepted' | 'ignored' | 'exception' | 'corrupt_reply';
  rx_len: number;
  turnaround_us: number;
}

export interface BfiFaultVectorResult {
  name: string;
  fault_ignored: boolean;
  recovered: boolean;
  recovery_us: number;
}

export interface BfiRunResult {
  event: 'result';
  mode: BfiModeId;
  ok: boolean;
  aborted?: boolean;
  post_health_ok: boolean;
  post_latency_us?: number;

  // timing_profile
  cycles?: number;
  ok_count?: number;
  timeout_count?: number;
  crc_error_count?: number;
  exception_count?: number;
  min_turnaround_us?: number;
  avg_turnaround_us?: number;
  p50_turnaround_us?: number;
  p95_turnaround_us?: number;
  max_turnaround_us?: number;
  jitter_us?: number;

  // intra_frame_gap
  split_at?: number;
  t35_us?: number;
  accepted_over_t35?: number;
  steps?: BfiGapStepResult[];

  // turnaround_collide
  delay_us?: number;
  edges_caught?: number;

  // uart_bit_faults
  break_us?: number;
  vectors?: BfiFaultVectorResult[];

  // line_saturation / fuzz_sweep / batch_replay
  frames_sent?: number;
  elapsed_ms?: number;
  inter_frame_us?: number;
  seed?: number;
  checkpoint_fails?: number;
  first_fail_from?: number;
  first_fail_to?: number;
  verify_replies?: boolean;
  outcomes?: string;

  // bus_short
  short_ms?: number;
  pre_health_ok?: boolean;
  pre_latency_us?: number;
}

export type BfiStreamEvent =
  | BfiHelloResponse
  | BfiPinCheckResult
  | BfiSampleEvent
  | BfiProgressEvent
  | BfiRunResult
  | { event: 'pong'; ok: boolean; uptime_ms: number }
  | { event: 'aborted'; ok: boolean }
  | { event: 'error'; message: string };

export interface BfiRunRequest {
  mode: BfiModeId;
  baud: number;
  parity: 'none' | 'even' | 'odd';
  stop_bits: 1 | 2;
  slave: number;
  req_hex: string;
  health_hex?: string;
  collide_hex?: string;
  frames_hex?: string;
  verify_replies?: boolean;
  split_at?: number;
  gap_us_list?: number[];
  delay_us?: number;
  break_us?: number;
  inter_frame_us?: number;
  short_ms?: number;
  timeout_ms?: number;
  cycles?: number;
  seed?: number;
}
