import type { LineEndingType } from './serial';

export type PlotAcquisitionConfig =
  | {
      mode: 'stream';
    }
  | {
      mode: 'poll';
      intervalMs: number;
      tx: {
        format: 'hex' | 'ascii';
        payload: string;
        lineEnding?: LineEndingType;
        appendModbusCrc?: boolean;
      };
    };

export type PlotFramingConfig =
  | {
      type: 'delimiter';
      delimiter: string; // Supports "\n", "\r\n", ",", "\0", or custom string
    }
  | {
      type: 'cobs'; // 0x00 sentinel-terminated Consistent Overhead Byte Stuffing
    }
  | {
      type: 'idle_gap';
      timeoutMs: number; // Flush packet after N ms of silence (Modbus RTU / raw binary)
    }
  | {
      type: 'fixed_size';
      size: number;
    };

export type BinaryDataType =
  | 'uint8'
  | 'int8'
  | 'uint16_be'
  | 'uint16_le'
  | 'int16_be'
  | 'int16_le'
  | 'uint32_be'
  | 'uint32_le'
  | 'int32_be'
  | 'int32_le'
  | 'float32_be'
  | 'float32_le';

export interface PlotChannelBase {
  id: string;
  name: string;
  unit?: string;
  color: string;
  scale?: number;  // default 1
  offset?: number; // default 0
  visible?: boolean; // default true
}

export interface DelimitedPlotChannel extends PlotChannelBase {
  index: number;
}

export interface PathPlotChannel extends PlotChannelBase {
  path: string; // e.g. "$.temp" or "imu.accel[0]"
}

export interface BinaryPlotChannel extends PlotChannelBase {
  offsetByte: number;
  dtype: BinaryDataType;
}

export interface BinaryMatchRule {
  offset: number;
  equals: number;
}

export type PlotDecoderConfig =
  | {
      type: 'delimited';
      separator: 'whitespace' | 'comma' | 'semicolon' | 'tab' | 'custom';
      customSeparator?: string;
      channels: DelimitedPlotChannel[];
    }
  | {
      type: 'json';
      channels: PathPlotChannel[];
    }
  | {
      type: 'binary';
      verifyModbusCrc?: boolean;
      match?: BinaryMatchRule[];
      channels: BinaryPlotChannel[];
    };
  // Reserved for future CBOR decoder support:
  // | { type: 'cbor'; channels: PathPlotChannel[] }

export interface PlotProfile {
  schemaVersion: 1;
  id: string;
  name: string;
  description?: string;
  acquisition: PlotAcquisitionConfig;
  framing: PlotFramingConfig;
  decoder: PlotDecoderConfig;
}

export type PlotXAxisMode = 'samples' | 'time';

export interface PlotSamplePoint {
  sampleIndex: number;
  timestamp: number;
  values: Record<string, number>;
}
