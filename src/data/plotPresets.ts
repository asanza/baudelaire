import type { PlotProfile } from '../types/plotter';
import { CHANNEL_PALETTE } from '../utils/plotEngine';

export const DEFAULT_PLOT_PROFILES: PlotProfile[] = [
  {
    schemaVersion: 1,
    id: 'preset-space-3ch',
    name: 'Space-Separated 3-Channel Stream',
    description: 'ASCII numbers separated by spaces and newlines (e.g. 10.2 11.4 9.8\\r\\n)',
    acquisition: {
      mode: 'stream',
    },
    framing: {
      type: 'delimiter',
      delimiter: '\\n',
    },
    decoder: {
      type: 'delimited',
      separator: 'whitespace',
      channels: [
        { id: 'ch1', name: 'Channel 1', index: 0, unit: 'V', color: CHANNEL_PALETTE[0], scale: 1, offset: 0, visible: true },
        { id: 'ch2', name: 'Channel 2', index: 1, unit: 'A', color: CHANNEL_PALETTE[1], scale: 1, offset: 0, visible: true },
        { id: 'ch3', name: 'Channel 3', index: 2, unit: '°C', color: CHANNEL_PALETTE[2], scale: 1, offset: 0, visible: true },
      ],
    },
  },
  {
    schemaVersion: 1,
    id: 'preset-modbus-vfd',
    name: 'RS-485 Modbus VFD (Node 0x01)',
    description: 'Extracts Motor RPM and Phase Current from Node 0x01 FC03 responses (works in Passive Mode too)',
    acquisition: {
      mode: 'poll',
      intervalMs: 400,
      tx: {
        format: 'hex',
        payload: '01 03 00 00 00 02',
        appendModbusCrc: true,
      },
    },
    framing: {
      type: 'idle_gap',
      timeoutMs: 15,
    },
    decoder: {
      type: 'binary',
      verifyModbusCrc: true,
      match: [
        { offset: 0, equals: 0x01 },
        { offset: 1, equals: 0x03 },
      ],
      channels: [
        {
          id: 'rpm',
          name: 'Motor Speed',
          offsetByte: 3,
          dtype: 'uint16_be',
          unit: 'rpm',
          color: CHANNEL_PALETTE[0],
          scale: 1,
          offset: 0,
          visible: true,
        },
        {
          id: 'current',
          name: 'Phase Current',
          offsetByte: 5,
          dtype: 'uint16_be',
          unit: 'A',
          color: CHANNEL_PALETTE[2],
          scale: 0.1,
          offset: 0,
          visible: true,
        },
      ],
    },
  },
  {
    schemaVersion: 1,
    id: 'preset-modbus-env',
    name: 'RS-485 Env Sensor (Node 0x02)',
    description: 'Decodes Temperature and Relative Humidity from Node 0x02 FC04 bus frames',
    acquisition: {
      mode: 'stream',
    },
    framing: {
      type: 'idle_gap',
      timeoutMs: 15,
    },
    decoder: {
      type: 'binary',
      verifyModbusCrc: true,
      match: [
        { offset: 0, equals: 0x02 },
        { offset: 1, equals: 0x04 },
      ],
      channels: [
        {
          id: 'temp',
          name: 'Temperature',
          offsetByte: 3,
          dtype: 'uint16_be',
          unit: '°C',
          color: CHANNEL_PALETTE[5],
          scale: 0.1,
          offset: 0,
          visible: true,
        },
        {
          id: 'rh',
          name: 'Humidity',
          offsetByte: 5,
          dtype: 'uint16_be',
          unit: '%RH',
          color: CHANNEL_PALETTE[6],
          scale: 0.1,
          offset: 0,
          visible: true,
        },
      ],
    },
  },
  {
    schemaVersion: 1,
    id: 'preset-csv-3ch',
    name: 'CSV Comma-Separated Stream',
    description: 'Comma-separated numeric channels terminated by newline',
    acquisition: {
      mode: 'stream',
    },
    framing: {
      type: 'delimiter',
      delimiter: '\\n',
    },
    decoder: {
      type: 'delimited',
      separator: 'comma',
      channels: [
        { id: 'x', name: 'X', index: 0, unit: 'g', color: CHANNEL_PALETTE[0], scale: 1, offset: 0, visible: true },
        { id: 'y', name: 'Y', index: 1, unit: 'g', color: CHANNEL_PALETTE[1], scale: 1, offset: 0, visible: true },
        { id: 'z', name: 'Z', index: 2, unit: 'g', color: CHANNEL_PALETTE[2], scale: 1, offset: 0, visible: true },
      ],
    },
  },
  {
    schemaVersion: 1,
    id: 'preset-json-lines',
    name: 'JSON Lines Telemetry',
    description: 'Newline-delimited JSON objects (e.g. {"v": 24.1, "i": 1.42})',
    acquisition: {
      mode: 'stream',
    },
    framing: {
      type: 'delimiter',
      delimiter: '\\n',
    },
    decoder: {
      type: 'json',
      channels: [
        { id: 'v', name: 'Bus Voltage', path: '$.v', unit: 'V', color: CHANNEL_PALETTE[0], scale: 1, offset: 0, visible: true },
        { id: 'i', name: 'Load Current', path: '$.i', unit: 'A', color: CHANNEL_PALETTE[1], scale: 1, offset: 0, visible: true },
      ],
    },
  },
  {
    schemaVersion: 1,
    id: 'preset-cobs-binary',
    name: 'COBS Binary Packet (2x int16 LE)',
    description: '0x00-terminated COBS frames containing little-endian 16-bit signed integers',
    acquisition: {
      mode: 'stream',
    },
    framing: {
      type: 'cobs',
    },
    decoder: {
      type: 'binary',
      channels: [
        { id: 'adc0', name: 'ADC Ch 0', offsetByte: 0, dtype: 'int16_le', unit: 'mV', color: CHANNEL_PALETTE[3], scale: 1, offset: 0, visible: true },
        { id: 'adc1', name: 'ADC Ch 1', offsetByte: 2, dtype: 'int16_le', unit: 'mV', color: CHANNEL_PALETTE[4], scale: 1, offset: 0, visible: true },
      ],
    },
  },
];
