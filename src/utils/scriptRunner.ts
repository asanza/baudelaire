import type { ScriptLogEntry, SerialFrame } from '../types/serial';
import {
  computeModbusCrc16,
  encodeAsciiWithLineEnding,
  formatHexBytes,
  parseHexInput,
} from './serialProtocol';

export interface ScriptRuntimeBridge {
  isConnected: () => boolean;
  isPassiveMode: () => boolean;
  sendBytes: (bytes: number[]) => Promise<void>;
  getRecentFrames: () => SerialFrame[];
  subscribeFrames: (listener: (frame: SerialFrame) => void) => () => void;
  onLog: (entry: ScriptLogEntry) => void;
}

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

export async function runAutomatedTestScript(
  code: string,
  bridge: ScriptRuntimeBridge,
  signal: AbortSignal
): Promise<{ passed: boolean; assertionsPassed: number; assertionsFailed: number }> {
  let assertionsPassed = 0;
  let assertionsFailed = 0;

  const emitLog = (level: ScriptLogEntry['level'], message: string) => {
    bridge.onLog({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: Date.now(),
      level,
      message,
    });
  };

  const checkAborted = () => {
    if (signal.aborted) {
      throw new Error('Test script aborted by user.');
    }
  };

  const portApi = {
    log: (msg: unknown) => {
      checkAborted();
      emitLog('info', String(msg));
    },

    sleep: (ms: number) =>
      new Promise<void>((resolve, reject) => {
        if (signal.aborted) {
          reject(new Error('Test script aborted by user.'));
          return;
        }
        const timer = window.setTimeout(() => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        }, Math.max(0, ms));
        const onAbort = () => {
          window.clearTimeout(timer);
          reject(new Error('Test script aborted by user.'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }),

    crc16: (hexStr: string): string => {
      const parsed = parseHexInput(hexStr);
      if (!parsed.valid) throw new Error(parsed.error || 'Invalid hex input for crc16');
      const [lo, hi] = computeModbusCrc16(parsed.bytes);
      return formatHexBytes([...parsed.bytes, lo, hi]);
    },

    sendHex: async (hexStr: string, appendCrc = false) => {
      checkAborted();
      if (!bridge.isConnected()) throw new Error('Port is not connected.');
      if (bridge.isPassiveMode()) throw new Error('Cannot transmit while Passive Mode is active.');
      const parsed = parseHexInput(hexStr);
      if (!parsed.valid) throw new Error(parsed.error || 'Invalid hex input');
      let payload = parsed.bytes;
      if (appendCrc && payload.length > 0) {
        const [lo, hi] = computeModbusCrc16(payload);
        payload = [...payload, lo, hi];
      }
      await bridge.sendBytes(payload);
      emitLog('tx', `TX HEX: ${formatHexBytes(payload)}`);
    },

    sendAscii: async (text: string, lineEnding: 'none' | 'cr' | 'lf' | 'crlf' = 'cr') => {
      checkAborted();
      if (!bridge.isConnected()) throw new Error('Port is not connected.');
      if (bridge.isPassiveMode()) throw new Error('Cannot transmit while Passive Mode is active.');
      const bytes = encodeAsciiWithLineEnding(text, lineEnding);
      await bridge.sendBytes(bytes);
      emitLog('tx', `TX ASCII: ${text.replace(/\r/g, '\\r').replace(/\n/g, '\\n')}`);
    },

    waitForHex: (pattern: string | RegExp, timeoutMs = 2500): Promise<string> => {
      checkAborted();
      return new Promise((resolve, reject) => {
        let settled = false;
        const normalize = (s: string) => s.replace(/\s+/g, '').toUpperCase();

        const matches = (hexStr: string) => {
          if (typeof pattern === 'string') {
            return normalize(hexStr).includes(normalize(pattern));
          }
          return pattern.test(hexStr);
        };

        const cleanup = () => {
          window.clearTimeout(timer);
          unsub();
          signal.removeEventListener('abort', onAbort);
        };

        const onAbort = () => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new Error('Test script aborted by user.'));
        };

        const unsub = bridge.subscribeFrames((frame) => {
          if (frame.direction === 'TX' || frame.direction === 'SYS') return;
          const hex = formatHexBytes(frame.bytes);
          if (matches(hex)) {
            if (settled) return;
            settled = true;
            cleanup();
            emitLog('rx', `Matched RX HEX: ${hex}`);
            resolve(hex);
          }
        });

        const timer = window.setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new Error(`Timeout (${timeoutMs}ms) waiting for hex pattern: ${String(pattern)}`));
        }, timeoutMs);

        signal.addEventListener('abort', onAbort, { once: true });
      });
    },

    waitForText: (pattern: string | RegExp, timeoutMs = 2500): Promise<string> => {
      checkAborted();
      return new Promise((resolve, reject) => {
        let settled = false;
        let accumulated = '';

        const matches = (text: string) => {
          if (typeof pattern === 'string') {
            return text.includes(pattern);
          }
          return pattern.test(text);
        };

        const cleanup = () => {
          window.clearTimeout(timer);
          unsub();
          signal.removeEventListener('abort', onAbort);
        };

        const onAbort = () => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new Error('Test script aborted by user.'));
        };

        const unsub = bridge.subscribeFrames((frame) => {
          if (frame.direction === 'TX' || frame.direction === 'SYS') return;
          accumulated += frame.text;
          if (matches(accumulated)) {
            if (settled) return;
            settled = true;
            cleanup();
            emitLog('rx', `Matched RX Text: ${frame.text.trim() || pattern}`);
            resolve(accumulated);
          }
        });

        const timer = window.setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new Error(`Timeout (${timeoutMs}ms) waiting for text: ${String(pattern)}`));
        }, timeoutMs);

        signal.addEventListener('abort', onAbort, { once: true });
      });
    },

    assert: (condition: boolean, message: string) => {
      checkAborted();
      if (condition) {
        assertionsPassed++;
        emitLog('pass', `PASS: ${message}`);
      } else {
        assertionsFailed++;
        emitLog('fail', `FAIL: ${message}`);
        throw new Error(`Assertion failed: ${message}`);
      }
    },
  };

  try {
    const fn = new AsyncFunction('port', code);
    await fn(portApi);
    return {
      passed: assertionsFailed === 0,
      assertionsPassed,
      assertionsFailed,
    };
  } catch (err) {
    emitLog('error', err instanceof Error ? err.message : String(err));
    return {
      passed: false,
      assertionsPassed,
      assertionsFailed: Math.max(1, assertionsFailed),
    };
  }
}
