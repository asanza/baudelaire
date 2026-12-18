import type { SimulatorSecurityProfile } from '../types/modbusSecurity';
import type { PortDescriptor, SerialPortConfig, SimulatorProfile } from '../types/serial';
import { BfiPico2WSimulator } from '../utils/bfiSimulator';
import { GenericModbusRelaySimulator } from '../utils/modbusDeviceSimulator';
import { computeModbusCrc16, formatHexBytes, verifyModbusCrc16 } from '../utils/serialProtocol';

export interface IncomingPacket {
  bytes: number[];
  direction: 'RX' | 'BUS';
  busNode?: string;
}

export interface SerialTransportCallbacks {
  onData: (packet: IncomingPacket) => void;
  onError: (message: string) => void;
  onClose: () => void;
}

interface WebSerialPort {
  open: (options: {
    baudRate: number;
    dataBits?: 7 | 8;
    parity?: 'none' | 'even' | 'odd';
    stopBits?: 1 | 2;
    flowControl?: 'none' | 'hardware';
  }) => Promise<void>;
  close: () => Promise<void>;
  setSignals?: (signals: { requestToSend?: boolean; dataTerminalReady?: boolean }) => Promise<void>;
  readable: ReadableStream<Uint8Array> | null;
  writable: WritableStream<Uint8Array> | null;
}

interface NavigatorWithSerial {
  serial: {
    requestPort: () => Promise<WebSerialPort>;
    getPorts: () => Promise<WebSerialPort[]>;
  };
}

export class SerialTransportManager {
  private activeKind: 'none' | 'electron' | 'webserial' | 'websocket' | 'simulator' = 'none';
  private activeConfig: SerialPortConfig | null = null;
  private callbacks: SerialTransportCallbacks;

  // Web Serial handles
  private webPort: WebSerialPort | null = null;
  private webReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private webKeepReading = false;

  // WebSocket handles (Pico 2 W USB NCM HTTP/WS Appliance)
  private ws: WebSocket | null = null;
  private wsUserClosed = false;

  // Electron cleanup handles
  private electronUnsubData: (() => void) | null = null;
  private electronUnsubErr: (() => void) | null = null;
  private electronUnsubClose: (() => void) | null = null;

  // Simulator state
  private simProfile: SimulatorProfile = 'rs485-modbus';
  private simTimers: number[] = [];
  private simLineBuffer = '';
  private simHistory: string[] = ['status', 'sensors', 'help'];
  private simHistoryIdx = -1;
  private simBusStep = 0;
  private modbusRelaySim = new GenericModbusRelaySimulator(1);
  private bfiPico2WSim = new BfiPico2WSimulator();

  constructor(callbacks: SerialTransportCallbacks) {
    this.callbacks = callbacks;
  }

  public setModbusSimSecurityProfile(profile: SimulatorSecurityProfile): void {
    this.modbusRelaySim.setSecurityProfile(profile);
    this.bfiPico2WSim.setSecurityProfile(profile);
  }

  public getModbusSimSecurityProfile(): SimulatorSecurityProfile {
    return this.modbusRelaySim.getSecurityProfile();
  }

  public isElectronAvailable(): boolean {
    return typeof window !== 'undefined' && Boolean(window.electronSerial);
  }

  public isWebSerialAvailable(): boolean {
    return typeof navigator !== 'undefined' && 'serial' in navigator;
  }

  public async isDevMode(): Promise<boolean> {
    if (this.isElectronAvailable() && window.electronSerial?.isDevMode) {
      try {
        return await window.electronSerial.isDevMode();
      } catch {
        return false;
      }
    }
    const hasQueryDev =
      typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('dev');
    return Boolean(import.meta.env.DEV || hasQueryDev);
  }

  public isPicoApplianceOrigin(): boolean {
    if (typeof window === 'undefined' || this.isElectronAvailable()) {
      return false;
    }
    if (new URLSearchParams(window.location.search).has('pico')) {
      return true;
    }
    const { protocol, hostname } = window.location;
    return protocol === 'http:' && (hostname === '192.168.7.1' || hostname.endsWith('.local'));
  }

  public getDefaultPicoWsUrl(): string {
    if (typeof window !== 'undefined' && this.isPicoApplianceOrigin()) {
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      return `${proto}//${window.location.host}/ws`;
    }
    return 'ws://192.168.7.1/ws';
  }

  public async listAvailablePorts(): Promise<PortDescriptor[]> {
    const ports: PortDescriptor[] = [];
    const picoHosted = this.isPicoApplianceOrigin();
    const electron = this.isElectronAvailable();
    const dev = await this.isDevMode();

    if (picoHosted) {
      const wsUrl = this.getDefaultPicoWsUrl();
      ports.push({
        id: 'ws://pico-appliance',
        label: 'Pico 2 W Onboard Probe (ws://192.168.7.1/ws)',
        manufacturer: 'Direct USB Network Bridge to RP2350A BFI/1.0 Hardware',
        transport: 'websocket',
        wsUrl,
      });
    }

    if (electron && window.electronSerial) {
      try {
        const nativePorts = await window.electronSerial.listPorts();
        for (const p of nativePorts) {
          ports.push({
            id: `electron://${p.path}`,
            label: p.path,
            manufacturer: p.manufacturer || 'Native Serial Port',
            transport: 'electron',
          });
        }
      } catch {
        // Ignore listing error
      }
    }

    if (!picoHosted && (electron || dev)) {
      ports.push({
        id: 'ws://pico-appliance',
        label: 'Pico 2 W USB Network (ws://192.168.7.1/ws)',
        manufacturer: 'USB NCM Ethernet WebSocket Bridge (No Serial Driver Needed)',
        transport: 'websocket',
        wsUrl: 'ws://192.168.7.1/ws',
      });
    }

    if (dev || electron) {
      ports.push(
        {
          id: 'sim://rs485-modbus',
          label: '/dev/ttyUSB0 · RS-485 Field Bus (Sim)',
          manufacturer: 'Virtual RS-485 Multi-Drop (3 Nodes)',
          transport: 'simulator',
          simulatorProfile: 'rs485-modbus',
        },
        {
          id: 'sim://modbus-relay',
          label: '/dev/ttyUSB1 · 3-Phase Power Monitor (Sim)',
          manufacturer: 'Virtual Modbus RTU Power Monitor & Relay (Node 1)',
          transport: 'simulator',
          simulatorProfile: 'modbus-relay',
        },
        {
          id: 'sim://bfi-pico2w',
          label: '/dev/ttyACM2 · Pico 2 W BFI-1 Stress Probe (Sim)',
          manufacturer: 'Virtual RP2350A Cortex-M33 Zephyr BFI/1.0 Hardware Bench',
          transport: 'simulator',
          simulatorProfile: 'bfi-pico2w',
        },
        {
          id: 'sim://vt100-shell',
          label: '/dev/ttyACM0 · STM32 VT100 Console (Sim)',
          manufacturer: 'Virtual ANSI/VT100 RTOS Target',
          transport: 'simulator',
          simulatorProfile: 'vt100-shell',
        },
        {
          id: 'sim://telemetry-stream',
          label: '/dev/ttyACM1 · 3-Ch Sensor Stream (Sim)',
          manufacturer: 'Virtual Space-Delimited IMU / ADC Stream',
          transport: 'simulator',
          simulatorProfile: 'telemetry-stream',
        },
        {
          id: 'sim://loopback',
          label: '/dev/ttyS0 · Loopback Test Port (Sim)',
          manufacturer: 'Virtual TX->RX Loopback',
          transport: 'simulator',
          simulatorProfile: 'loopback',
        }
      );
    }

    return ports;
  }

  public async connect(descriptor: PortDescriptor, config: SerialPortConfig): Promise<void> {
    await this.disconnect();
    this.activeConfig = { ...config };

    if (descriptor.transport === 'electron') {
      await this.connectElectron(descriptor.label, config);
    } else if (descriptor.transport === 'webserial') {
      await this.connectWebSerial(config);
    } else if (descriptor.transport === 'websocket') {
      await this.connectWebSocket(descriptor.wsUrl || this.getDefaultPicoWsUrl());
    } else {
      this.connectSimulator(descriptor.simulatorProfile || 'rs485-modbus', config);
    }
  }

  public async requestAndConnectWebSerial(config: SerialPortConfig): Promise<PortDescriptor> {
    if (!this.isWebSerialAvailable()) {
      throw new Error('Web Serial API is not supported in this browser. Use Chrome, Edge, or Electron desktop.');
    }

    const nav = navigator as unknown as NavigatorWithSerial;
    const port = await nav.serial.requestPort();
    await this.disconnect();

    this.activeConfig = { ...config };
    this.webPort = port;

    await port.open({
      baudRate: config.baudRate,
      dataBits: config.dataBits,
      parity: config.parity,
      stopBits: config.stopBits,
      flowControl: config.flowControl,
    });

    if (port.setSignals) {
      await port.setSignals({
        requestToSend: !config.passiveMode && !config.rs485DeControl,
        dataTerminalReady: true,
      });
    }

    this.activeKind = 'webserial';
    this.startWebSerialReadLoop();

    return {
      id: `webserial://${Date.now()}`,
      label: 'USB Serial (Web Serial)',
      manufacturer: 'Hardware Adapter',
      transport: 'webserial',
    };
  }

  private async connectWebSerial(config: SerialPortConfig): Promise<void> {
    if (!this.webPort) {
      throw new Error('No Web Serial port selected.');
    }
    await this.webPort.open({
      baudRate: config.baudRate,
      dataBits: config.dataBits,
      parity: config.parity,
      stopBits: config.stopBits,
      flowControl: config.flowControl,
    });
    this.activeKind = 'webserial';
    this.startWebSerialReadLoop();
  }

  private startWebSerialReadLoop(): void {
    const port = this.webPort;
    if (!port?.readable) return;
    this.webKeepReading = true;

    const readLoop = async () => {
      while (port.readable && this.webKeepReading) {
        this.webReader = port.readable.getReader();
        try {
          while (true) {
            const { value, done } = await this.webReader.read();
            if (done) break;
            if (value && value.length > 0) {
              this.callbacks.onData({
                bytes: Array.from(value),
                direction: this.activeConfig?.passiveMode ? 'BUS' : 'RX',
                busNode: this.activeConfig?.passiveMode ? 'RS-485 Bus' : undefined,
              });
            }
          }
        } catch (err) {
          if (this.webKeepReading) {
            this.callbacks.onError(err instanceof Error ? err.message : 'Web Serial read error');
          }
        } finally {
          this.webReader?.releaseLock();
          this.webReader = null;
        }
      }
    };

    void readLoop();
  }

  private async connectElectron(portPath: string, config: SerialPortConfig): Promise<void> {
    const bridge = window.electronSerial;
    if (!bridge) {
      throw new Error('Electron serial bridge is unavailable.');
    }

    const res = await bridge.openPort({ ...config, portPath });
    if (!res.ok) {
      throw new Error(res.error || `Failed to open ${portPath}`);
    }

    this.activeKind = 'electron';
    this.electronUnsubData = bridge.onData((bytes) => {
      this.callbacks.onData({
        bytes,
        direction: this.activeConfig?.passiveMode ? 'BUS' : 'RX',
        busNode: this.activeConfig?.passiveMode ? 'RS-485 Bus' : undefined,
      });
    });
    this.electronUnsubErr = bridge.onError((err) => this.callbacks.onError(err));
    this.electronUnsubClose = bridge.onClose(() => {
      this.activeKind = 'none';
      this.callbacks.onClose();
    });
  }

  private async connectWebSocket(wsUrl: string): Promise<void> {
    this.wsUserClosed = false;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(wsUrl);
      ws.binaryType = 'arraybuffer';
      this.ws = ws;

      const timeoutId = window.setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          ws.close();
        } catch {
          // ignore
        }
        if (this.ws === ws) {
          this.ws = null;
        }
        reject(new Error(`Timed out connecting to Pico 2 W at ${wsUrl}. Verify USB cable and 192.168.7.x interface.`));
      }, 4500);

      ws.onopen = () => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timeoutId);
        this.activeKind = 'websocket';
        resolve();
      };

      ws.onerror = () => {
        if (!settled) {
          settled = true;
          window.clearTimeout(timeoutId);
          if (this.ws === ws) {
            this.ws = null;
          }
          reject(new Error(`Unable to reach Pico 2 W WebSocket at ${wsUrl}`));
        } else {
          this.callbacks.onError(`WebSocket error on ${wsUrl}`);
        }
      };

      ws.onmessage = (event) => {
        if (typeof event.data === 'string') {
          const encoded = new TextEncoder().encode(event.data);
          if (encoded.length > 0) {
            this.callbacks.onData({
              bytes: Array.from(encoded),
              direction: this.activeConfig?.passiveMode ? 'BUS' : 'RX',
              busNode: 'BFI-1 Pico 2 W (WS)',
            });
          }
        } else if (event.data instanceof ArrayBuffer) {
          const arr = Array.from(new Uint8Array(event.data));
          if (arr.length > 0) {
            this.callbacks.onData({
              bytes: arr,
              direction: this.activeConfig?.passiveMode ? 'BUS' : 'RX',
              busNode: 'BFI-1 Pico 2 W (WS)',
            });
          }
        }
      };

      ws.onclose = () => {
        window.clearTimeout(timeoutId);
        if (this.ws === ws) {
          this.ws = null;
        }
        if (!settled) {
          settled = true;
          reject(new Error(`WebSocket connection closed (${wsUrl})`));
          return;
        }
        const wasActive = this.activeKind === 'websocket';
        if (wasActive) {
          this.activeKind = 'none';
          if (!this.wsUserClosed) {
            this.callbacks.onClose();
          }
        }
      };
    });
  }

  private connectSimulator(profile: SimulatorProfile, config: SerialPortConfig): void {
    this.activeKind = 'simulator';
    this.simProfile = profile;
    this.simLineBuffer = '';
    this.simBusStep = 0;

    if (profile === 'modbus-relay') {
      this.modbusRelaySim.resetHealthyState();
      return;
    }

    if (profile === 'bfi-pico2w') {
      this.bfiPico2WSim.reset();
      return;
    }

    if (profile === 'rs485-modbus') {
      // Periodic multi-node RS-485 traffic so passive monitor immediately sees realistic bus frames
      const emitNextBusExchange = () => {
        if (this.activeKind !== 'simulator' || this.simProfile !== 'rs485-modbus') return;
        const step = this.simBusStep % 3;
        this.simBusStep++;

        if (step === 0) {
          // Master polls Node 0x01 (VFD Motor Drive - 2 registers starting at 0x0000)
          const reqPayload = [0x01, 0x03, 0x00, 0x00, 0x00, 0x02];
          const [lo, hi] = computeModbusCrc16(reqPayload);
          this.callbacks.onData({
            bytes: [...reqPayload, lo, hi],
            direction: 'BUS',
            busNode: 'Master → Node 0x01',
          });

          const t = window.setTimeout(() => {
            if (this.activeKind !== 'simulator') return;
            const rpm = 1420 + Math.floor(Math.random() * 45);
            const amps = 124 + Math.floor(Math.random() * 12);
            const respPayload = [
              0x01,
              0x03,
              0x04,
              (rpm >> 8) & 0xff,
              rpm & 0xff,
              (amps >> 8) & 0xff,
              amps & 0xff,
            ];
            const [rLo, rHi] = computeModbusCrc16(respPayload);
            this.callbacks.onData({
              bytes: [...respPayload, rLo, rHi],
              direction: 'BUS',
              busNode: 'Node 0x01 → Master',
            });
          }, 28);
          this.simTimers.push(t);
        } else if (step === 1) {
          // Master polls Node 0x02 (Env Sensor - Temp & Humidity)
          const reqPayload = [0x02, 0x04, 0x00, 0x10, 0x00, 0x02];
          const [lo, hi] = computeModbusCrc16(reqPayload);
          this.callbacks.onData({
            bytes: [...reqPayload, lo, hi],
            direction: 'BUS',
            busNode: 'Master → Node 0x02',
          });

          const t = window.setTimeout(() => {
            if (this.activeKind !== 'simulator') return;
            const tempX10 = 238 + Math.floor(Math.random() * 14);
            const rhX10 = 460 + Math.floor(Math.random() * 20);
            const respPayload = [
              0x02,
              0x04,
              0x04,
              (tempX10 >> 8) & 0xff,
              tempX10 & 0xff,
              (rhX10 >> 8) & 0xff,
              rhX10 & 0xff,
            ];
            const [rLo, rHi] = computeModbusCrc16(respPayload);
            this.callbacks.onData({
              bytes: [...respPayload, rLo, rHi],
              direction: 'BUS',
              busNode: 'Node 0x02 → Master',
            });
          }, 24);
          this.simTimers.push(t);
        } else {
          // Master writes setpoint to Node 0x03 (Relay Controller)
          const reqPayload = [0x03, 0x06, 0x00, 0x01, 0x00, 0x0f];
          const [lo, hi] = computeModbusCrc16(reqPayload);
          this.callbacks.onData({
            bytes: [...reqPayload, lo, hi],
            direction: 'BUS',
            busNode: 'Master → Node 0x03',
          });

          const t = window.setTimeout(() => {
            if (this.activeKind !== 'simulator') return;
            this.callbacks.onData({
              bytes: [...reqPayload, lo, hi],
              direction: 'BUS',
              busNode: 'Node 0x03 → Master',
            });
          }, 21);
          this.simTimers.push(t);
        }
      };

      const initialTimer = window.setTimeout(emitNextBusExchange, 240);
      const interval = window.setInterval(emitNextBusExchange, 1850);
      this.simTimers.push(initialTimer, interval);
    } else if (profile === 'vt100-shell') {
      const bootTimer = window.setTimeout(() => {
        if (this.activeKind !== 'simulator') return;
        const banner =
          `\x1b[2J\x1b[H` +
          `\x1b[1;36mSTM32H7 Embedded Telemetry Shell\x1b[0m  (\x1b[32mVT100/ANSI Ready\x1b[0m · ${config.baudRate} 8N1)\r\n` +
          `\x1b[90mType 'help' for commands: status, sensors, top, modbus, clear\x1b[0m\r\n\r\n` +
          `\x1b[32mrtos@node-04\x1b[0m:\x1b[34m~\x1b[0m# `;
        this.callbacks.onData({
          bytes: Array.from(new TextEncoder().encode(banner)),
          direction: 'RX',
        });
      }, 140);
      this.simTimers.push(bootTimer);
    } else if (profile === 'telemetry-stream') {
      let tick = 0;
      const encoder = new TextEncoder();
      const emitSample = () => {
        if (this.activeKind !== 'simulator' || this.simProfile !== 'telemetry-stream') return;
        tick++;
        const t = tick * 0.14;
        const ch1 = (12.0 + Math.sin(t) * 2.4 + (Math.random() - 0.5) * 0.25).toFixed(2);
        const ch2 = (5.0 + Math.cos(t * 0.7) * 1.6 + (Math.random() - 0.5) * 0.15).toFixed(2);
        const ch3 = (24.5 + Math.sin(t * 0.25) * 0.9 + (Math.random() - 0.5) * 0.08).toFixed(2);
        const line = `${ch1} ${ch2} ${ch3}\r\n`;
        this.callbacks.onData({
          bytes: Array.from(encoder.encode(line)),
          direction: 'RX',
        });
      };
      const t0 = window.setTimeout(emitSample, 120);
      const interval = window.setInterval(emitSample, 120);
      this.simTimers.push(t0, interval);
    }
  }

  public setPassiveMode(passive: boolean): void {
    if (this.activeConfig) {
      this.activeConfig.passiveMode = passive;
    }
    if (this.activeKind === 'electron' && window.electronSerial) {
      void window.electronSerial.setSignals({ rts: !passive, dtr: true });
    } else if (this.activeKind === 'webserial' && this.webPort?.setSignals) {
      void this.webPort.setSignals({ requestToSend: !passive, dataTerminalReady: true });
    }
  }

  public async writeBytes(bytes: number[]): Promise<void> {
    if (this.activeConfig?.passiveMode) {
      throw new Error('Transmit blocked: Passive RS-485 listen mode is active.');
    }
    if (this.activeKind === 'none') {
      throw new Error('Serial port is not connected.');
    }

    if (this.activeKind === 'electron' && window.electronSerial) {
      const res = await window.electronSerial.writeBytes(bytes);
      if (!res.ok) throw new Error(res.error || 'Electron write error');
      return;
    }

    if (this.activeKind === 'webserial') {
      if (!this.webPort?.writable) throw new Error('Port is not writable.');
      const writer = this.webPort.writable.getWriter();
      try {
        await writer.write(new Uint8Array(bytes));
      } finally {
        writer.releaseLock();
      }
      return;
    }

    if (this.activeKind === 'websocket') {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        throw new Error('Pico 2 W WebSocket is not connected.');
      }
      const text = new TextDecoder().decode(new Uint8Array(bytes));
      this.ws.send(text);
      return;
    }

    // Simulator write behavior
    this.handleSimulatorTx(bytes);
  }

  private handleSimulatorTx(bytes: number[]): void {
    if (this.simProfile === 'loopback') {
      const t = window.setTimeout(() => {
        if (this.activeKind !== 'simulator') return;
        this.callbacks.onData({
          bytes: [...bytes],
          direction: 'RX',
        });
      }, 15);
      this.simTimers.push(t);
      return;
    }

    if (this.simProfile === 'bfi-pico2w') {
      const encoder = new TextEncoder();
      this.bfiPico2WSim.handleIncomingBytes(bytes, (jsonLine) => {
        if (this.activeKind !== 'simulator' || this.simProfile !== 'bfi-pico2w') return;
        this.callbacks.onData({
          bytes: Array.from(encoder.encode(`${jsonLine}\n`)),
          direction: 'RX',
          busNode: 'BFI-1 Pico 2 W',
        });
      });
      return;
    }

    if (this.simProfile === 'modbus-relay') {
      const reply = this.modbusRelaySim.handleRequest(bytes);
      if (reply) {
        const t = window.setTimeout(() => {
          this.simTimers = this.simTimers.filter((id) => id !== t);
          if (this.activeKind !== 'simulator' || this.simProfile !== 'modbus-relay') return;
          this.callbacks.onData({
            bytes: reply,
            direction: 'RX',
            busNode: 'Power Monitor (Node 0x01)',
          });
        }, 12);
        this.simTimers.push(t);
      }
      return;
    }

    if (this.simProfile === 'rs485-modbus') {
      // Respond if it looks like a valid Modbus RTU request to Node 1..3
      if (bytes.length >= 6 && bytes[0] >= 1 && bytes[0] <= 3 && verifyModbusCrc16(bytes)) {
        const node = bytes[0];
        const fc = bytes[1];
        const t = window.setTimeout(() => {
          if (this.activeKind !== 'simulator') return;
          if (fc === 0x03 || fc === 0x04) {
            const regCount = Math.min(8, Math.max(1, bytes[5] || 2));
            const payload = [node, fc, regCount * 2];
            for (let i = 0; i < regCount; i++) {
              const val = 0x0400 + node * 0x100 + i * 17 + Math.floor(Math.random() * 9);
              payload.push((val >> 8) & 0xff, val & 0xff);
            }
            const [lo, hi] = computeModbusCrc16(payload);
            this.callbacks.onData({
              bytes: [...payload, lo, hi],
              direction: 'RX',
              busNode: `Node 0x0${node} Reply`,
            });
          } else if (fc === 0x06) {
            this.callbacks.onData({
              bytes: [...bytes],
              direction: 'RX',
              busNode: `Node 0x0${node} Ack`,
            });
          }
        }, 22);
        this.simTimers.push(t);
      } else {
        // Generic hex echo acknowledgement from test bench
        const text = new TextDecoder().decode(new Uint8Array(bytes));
        if (text.trim().toUpperCase().startsWith('*IDN?')) {
          const reply = 'SerialBus,RS485-Bench-Node01,FW2.4.1\r\n';
          const t = window.setTimeout(() => {
            if (this.activeKind !== 'simulator') return;
            this.callbacks.onData({
              bytes: Array.from(new TextEncoder().encode(reply)),
              direction: 'RX',
              busNode: 'Node 0x01',
            });
          }, 18);
          this.simTimers.push(t);
        }
      }
      return;
    }

    if (this.simProfile === 'vt100-shell') {
      const encoder = new TextEncoder();
      const emitStr = (str: string) => {
        this.callbacks.onData({
          bytes: Array.from(encoder.encode(str)),
          direction: 'RX',
        });
      };

      // Handle raw VT100 keystrokes (including arrow up/down, Ctrl+C, backspace, Enter)
      if (bytes.length === 3 && bytes[0] === 0x1b && bytes[1] === 0x5b) {
        if (bytes[2] === 0x41 && this.simHistory.length > 0) {
          // Arrow Up
          this.simHistoryIdx = Math.min(this.simHistory.length - 1, this.simHistoryIdx + 1);
          const cmd = this.simHistory[this.simHistory.length - 1 - this.simHistoryIdx];
          this.simLineBuffer = cmd;
          emitStr(`\r\x1b[K\x1b[32mrtos@node-04\x1b[0m:\x1b[34m~\x1b[0m# ${cmd}`);
        } else if (bytes[2] === 0x42) {
          // Arrow Down
          if (this.simHistoryIdx > 0) {
            this.simHistoryIdx--;
            const cmd = this.simHistory[this.simHistory.length - 1 - this.simHistoryIdx];
            this.simLineBuffer = cmd;
            emitStr(`\r\x1b[K\x1b[32mrtos@node-04\x1b[0m:\x1b[34m~\x1b[0m# ${cmd}`);
          } else {
            this.simHistoryIdx = -1;
            this.simLineBuffer = '';
            emitStr(`\r\x1b[K\x1b[32mrtos@node-04\x1b[0m:\x1b[34m~\x1b[0m# `);
          }
        }
        return;
      }

      const incoming = new TextDecoder().decode(new Uint8Array(bytes));
      for (const ch of incoming) {
        const code = ch.charCodeAt(0);
        if (code === 0x03) {
          // Ctrl+C
          this.simLineBuffer = '';
          emitStr(`^C\r\n\x1b[32mrtos@node-04\x1b[0m:\x1b[34m~\x1b[0m# `);
        } else if (code === 0x0c) {
          // Ctrl+L
          emitStr(`\x1b[2J\x1b[H\x1b[32mrtos@node-04\x1b[0m:\x1b[34m~\x1b[0m# ${this.simLineBuffer}`);
        } else if (ch === '\b' || code === 0x7f) {
          if (this.simLineBuffer.length > 0) {
            this.simLineBuffer = this.simLineBuffer.slice(0, -1);
            emitStr('\b \b');
          }
        } else if (ch === '\r' || ch === '\n') {
          const cmd = this.simLineBuffer.trim();
          this.simLineBuffer = '';
          this.simHistoryIdx = -1;
          if (cmd) {
            this.simHistory.push(cmd);
          }
          const t = window.setTimeout(() => {
            if (this.activeKind !== 'simulator') return;
            emitStr(this.executeVtCommand(cmd));
          }, 16);
          this.simTimers.push(t);
        } else if (code >= 32) {
          this.simLineBuffer += ch;
          emitStr(ch);
        }
      }
    }
  }

  private executeVtCommand(rawCmd: string): string {
    const prompt = `\x1b[32mrtos@node-04\x1b[0m:\x1b[34m~\x1b[0m# `;
    if (!rawCmd) return `\r\n${prompt}`;

    const [cmd, ...args] = rawCmd.split(/\s+/);
    switch (cmd.toLowerCase()) {
      case 'help':
        return (
          `\r\n\x1b[1;37mAvailable RTOS Commands:\x1b[0m\r\n` +
          `  \x1b[36mstatus\x1b[0m    System health, uptime, UART RX/TX counters\r\n` +
          `  \x1b[36msensors\x1b[0m   Read live ADC and RS-485 field telemetry\r\n` +
          `  \x1b[36mtop\x1b[0m       Full-screen VT100 task utilization view\r\n` +
          `  \x1b[36mmodbus\x1b[0m    Dump last decoded RS-485 holding registers\r\n` +
          `  \x1b[36mversion\x1b[0m   Print firmware build info\r\n` +
          `  \x1b[36mclear\x1b[0m     Clear VT100 screen buffer (ESC[2J)\r\n` +
          `${prompt}`
        );
      case 'clear':
        return `\x1b[2J\x1b[H${prompt}`;
      case 'version':
        return `\r\n\x1b[1mSTM32H7-TelemetryOS v3.4.2\x1b[0m (FreeRTOS 11.1 · HAL 1.11)\r\n${prompt}`;
      case 'status':
        return (
          `\r\n\x1b[1;32m[OK]\x1b[0m System Nominal · Uptime: 14h 22m 09s · CPU Load: 18.4%\r\n` +
          `     UART1: ${this.activeConfig?.baudRate ?? 115200} bps · RS-485 DE: Auto · Heap Free: 312 KB\r\n` +
          `${prompt}`
        );
      case 'sensors': {
        const t = (24.1 + Math.random() * 0.8).toFixed(2);
        const v = (24.02 + Math.random() * 0.15).toFixed(2);
        const i = (1.42 + Math.random() * 0.09).toFixed(2);
        return (
          `\r\n\x1b[1;36mSensor Channel      Value       Status\x1b[0m\r\n` +
          `Core Temp           ${t} C     \x1b[32mNOMINAL\x1b[0m\r\n` +
          `Bus Voltage         ${v} V     \x1b[32mNOMINAL\x1b[0m\r\n` +
          `Load Current        ${i} A      \x1b[33mACTIVE\x1b[0m\r\n` +
          `${prompt}`
        );
      }
      case 'top':
        return (
          `\x1b[2J\x1b[H\x1b[7m RTOS Task Monitor (VT100 Full-Screen Mode)                              \x1b[0m\r\n` +
          `\x1b[1mPID   Task Name          State     Stack Free   CPU %\x1b[0m\r\n` +
          `01    modbus_poller      \x1b[32mREADY\x1b[0m     1420 B       8.2%\r\n` +
          `02    uart_rx_dma        \x1b[32mRUNNING\x1b[0m   2048 B       4.6%\r\n` +
          `03    telemetry_pub      \x1b[36mBLOCKED\x1b[0m   1880 B       3.1%\r\n` +
          `04    vt100_cli          \x1b[32mRUNNING\x1b[0m   3100 B       2.5%\r\n\r\n` +
          `${prompt}`
        );
      case 'modbus': {
        const sample = [0x01, 0x03, 0x04, 0x05, 0xa2, 0x00, 0x7e];
        const [lo, hi] = computeModbusCrc16(sample);
        return `\r\nLast Bus Frame: \x1b[33m${formatHexBytes([...sample, lo, hi])}\x1b[0m (CRC Valid)\r\n${prompt}`;
      }
      case 'echo':
        return `\r\n${args.join(' ')}\r\n${prompt}`;
      default:
        return `\r\n\x1b[31mUnknown command:\x1b[0m ${cmd}. Type 'help'.\r\n${prompt}`;
    }
  }

  public async disconnect(): Promise<void> {
    this.bfiPico2WSim.clearTimers();
    for (const id of this.simTimers) {
      window.clearTimeout(id);
      window.clearInterval(id);
    }
    this.simTimers = [];

    if (this.activeKind === 'electron' && window.electronSerial) {
      this.electronUnsubData?.();
      this.electronUnsubErr?.();
      this.electronUnsubClose?.();
      this.electronUnsubData = null;
      this.electronUnsubErr = null;
      this.electronUnsubClose = null;
      await window.electronSerial.closePort();
    } else if (this.activeKind === 'webserial') {
      this.webKeepReading = false;
      try {
        await this.webReader?.cancel();
      } catch {
        // ignore cancel error
      }
      try {
        await this.webPort?.close();
      } catch {
        // ignore close error
      }
      this.webPort = null;
    } else if (this.activeKind === 'websocket') {
      this.wsUserClosed = true;
      try {
        this.ws?.close(1000, 'Client disconnect');
      } catch {
        // ignore close error
      }
      this.ws = null;
    }

    this.activeKind = 'none';
  }
}
