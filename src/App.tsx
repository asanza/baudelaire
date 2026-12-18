import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { LeftSidebar } from './components/LeftSidebar';
import { ModbusConfigModal } from './components/ModbusConfigModal';
import type { AuditProgressState } from './components/ModbusSecurityAuditView';
import { ModbusViewport } from './components/ModbusViewport';
import { PlotConfigModal } from './components/PlotConfigModal';
import { PlotterViewport } from './components/PlotterViewport';
import { RightPanel } from './components/RightPanel';
import { SaveSessionModal } from './components/SaveSessionModal';
import { TerminalViewport } from './components/TerminalViewport';
import { TopBar } from './components/TopBar';
import { DEFAULT_MODBUS_MAPS } from './data/modbusPresets';
import { DEFAULT_PLOT_PROFILES } from './data/plotPresets';
import { DEFAULT_MACROS, DEFAULT_TEST_SCRIPTS } from './data/presets';
import { SerialTransportManager } from './services/serialTransport';
import type {
  BfiAuditIntensity,
  BfiHelloResponse,
  BfiPinCheckResult,
  BfiProgressEvent,
  BfiRunRequest,
  BfiRunResult,
  BfiSampleEvent,
} from './types/bfi';
import type {
  ModbusEntryLiveValue,
  ModbusPollStats,
  ModbusRegisterEntry,
  ModbusRegisterMap,
  ModbusWireLogEntry,
} from './types/modbus';
import type { Iec62443AuditReport, SimulatorSecurityProfile } from './types/modbusSecurity';
import type { PlotProfile, PlotSamplePoint, PlotXAxisMode } from './types/plotter';
import type {
  MacroItem,
  PortDescriptor,
  SavedSession,
  ScriptLogEntry,
  ScriptRunStatus,
  SerialFrame,
  SerialPortConfig,
  TerminalViewMode,
  TestScript,
} from './types/serial';
import {
  buildModbusReadRequest,
  buildModbusWriteMultipleRegistersRequest,
  buildModbusWriteSingleCoilRequest,
  buildModbusWriteSingleRegisterRequest,
  decodeBatchResponseValues,
  decodePassiveResponseWithQuery,
  encodeModbusEntryWriteWords,
  formatModbusAddressHex,
  parseModbusReadResponse,
  parseModbusWriteAck,
  parsePassiveMasterReadRequest,
  planModbusPollBatches,
  type PassiveModbusMasterQuery,
} from './utils/modbusEngine';
import {
  autoDetectProfileFromSamples,
  decodeFramedPacket,
  StreamFramer,
  type FramedPacket,
} from './utils/plotEngine';
import {
  bfiAbort,
  bfiHandshake,
  bfiPinCheck,
  bfiRunStressTest,
  type BfiWireTransport,
} from './utils/bfiClient';
import { runBfiHardwareAudit, runIec62443Sl1Audit } from './utils/modbusSecurityEngine';
import { runAutomatedTestScript } from './utils/scriptRunner';
import {
  computeModbusCrc16,
  decodeProtocolHint,
  encodeAsciiWithLineEnding,
  exportSessionToCsv,
  exportSessionToHexDump,
  exportSessionToJson,
  exportSessionToText,
  formatAsciiPrintable,
  formatHexBytes,
  parseHexInput,
  triggerFileDownload,
} from './utils/serialProtocol';
import { Vt100Emulator, type VtScreenState } from './utils/vt100Engine';

const STORAGE_KEYS = {
  darkMode: 'serialbus.darkMode',
  macros: 'serialbus.macros',
  scripts: 'serialbus.scripts',
  sessions: 'serialbus.sessions',
  plotProfiles: 'serialbus.plotProfiles',
  modbusMaps: 'serialbus.modbusMaps',
};

const INITIAL_CONFIG: SerialPortConfig = {
  portPath: '/dev/ttyUSB0',
  baudRate: 115200,
  dataBits: 8,
  parity: 'none',
  stopBits: 1,
  flowControl: 'none',
  passiveMode: false,
  rs485DeControl: true,
};

function readStorage<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export default function App() {
  const [darkMode, setDarkMode] = useState<boolean>(() =>
    readStorage<boolean>(STORAGE_KEYS.darkMode, true)
  );
  const [rightPanelOpen, setRightPanelOpen] = useState(false);

  // Port & Connection State
  const [ports, setPorts] = useState<PortDescriptor[]>([]);
  const [selectedPortId, setSelectedPortId] = useState<string>('sim://rs485-modbus');
  const [config, setConfig] = useState<SerialPortConfig>(INITIAL_CONFIG);
  const [isConnected, setIsConnected] = useState(false);
  const [isConnecting, setIsConnecting] = useState(false);

  // Terminal & Capture State
  const [viewMode, setViewMode] = useState<TerminalViewMode>('packet');
  const [autoScroll, setAutoScroll] = useState(true);
  const [showTimestamps, setShowTimestamps] = useState(true);
  const [frames, setFrames] = useState<SerialFrame[]>([]);

  const vtRef = useRef<Vt100Emulator>(new Vt100Emulator(96, 26));
  const [vtScreen, setVtScreen] = useState<VtScreenState>(() => vtRef.current.getSnapshot());

  // Saved Sessions
  const [savedSessions, setSavedSessions] = useState<SavedSession[]>(() =>
    readStorage<SavedSession[]>(STORAGE_KEYS.sessions, [])
  );
  const [loadedSession, setLoadedSession] = useState<SavedSession | null>(null);
  const [saveModalOpen, setSaveModalOpen] = useState(false);

  // Macros
  const [macros, setMacros] = useState<MacroItem[]>(() =>
    readStorage<MacroItem[]>(STORAGE_KEYS.macros, DEFAULT_MACROS)
  );
  const [activeRepeatMacroId, setActiveRepeatMacroId] = useState<string | null>(null);
  const repeatTimerRef = useRef<number | null>(null);

  // Scripting Engine
  const [scripts, setScripts] = useState<TestScript[]>(() =>
    readStorage<TestScript[]>(STORAGE_KEYS.scripts, DEFAULT_TEST_SCRIPTS)
  );
  const [selectedScriptId, setSelectedScriptId] = useState<string>(
    () => readStorage<TestScript[]>(STORAGE_KEYS.scripts, DEFAULT_TEST_SCRIPTS)[0]?.id ?? ''
  );
  const [scriptLogs, setScriptLogs] = useState<ScriptLogEntry[]>([]);
  const [scriptStatus, setScriptStatus] = useState<ScriptRunStatus>('idle');
  const scriptAbortRef = useRef<AbortController | null>(null);

  // Plotter State
  const [plotProfiles, setPlotProfiles] = useState<PlotProfile[]>(() =>
    readStorage<PlotProfile[]>(STORAGE_KEYS.plotProfiles, DEFAULT_PLOT_PROFILES)
  );
  const [activePlotProfileId, setActivePlotProfileId] = useState<string>(
    () =>
      readStorage<PlotProfile[]>(STORAGE_KEYS.plotProfiles, DEFAULT_PLOT_PROFILES)[0]?.id ??
      DEFAULT_PLOT_PROFILES[0].id
  );
  const [plotSamples, setPlotSamples] = useState<PlotSamplePoint[]>([]);
  const [plotPaused, setPlotPaused] = useState(false);
  const [plotXAxisMode, setPlotXAxisMode] = useState<PlotXAxisMode>('samples');
  const [plotSampleWindow, setPlotSampleWindow] = useState(250);
  const [plotTimeWindowSec, setPlotTimeWindowSec] = useState(30);
  const [plotConfigOpen, setPlotConfigOpen] = useState(false);

  const activePlotProfile =
    plotProfiles.find((p) => p.id === activePlotProfileId) ||
    plotProfiles[0] ||
    DEFAULT_PLOT_PROFILES[0];

  // Modbus Mode State
  const [modbusMaps, setModbusMaps] = useState<ModbusRegisterMap[]>(() =>
    readStorage<ModbusRegisterMap[]>(STORAGE_KEYS.modbusMaps, DEFAULT_MODBUS_MAPS)
  );
  const [activeModbusMapId, setActiveModbusMapId] = useState<string>(
    () =>
      readStorage<ModbusRegisterMap[]>(STORAGE_KEYS.modbusMaps, DEFAULT_MODBUS_MAPS)[0]?.id ??
      DEFAULT_MODBUS_MAPS[0].id
  );
  const [modbusLiveValues, setModbusLiveValues] = useState<Record<string, ModbusEntryLiveValue>>(
    {}
  );
  const [modbusPollStats, setModbusPollStats] = useState<ModbusPollStats>({
    okCount: 0,
    timeoutCount: 0,
    crcErrorCount: 0,
    exceptionCount: 0,
    lastLatencyMs: null,
    lastPollAt: null,
  });
  const [modbusPolling, setModbusPolling] = useState(false);
  const [modbusConfigOpen, setModbusConfigOpen] = useState(false);
  const [modbusWriteBusyId, setModbusWriteBusyId] = useState<string | null>(null);
  const [modbusWriteNotice, setModbusWriteNotice] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);
  const [modbusWireLogs, setModbusWireLogs] = useState<ModbusWireLogEntry[]>([]);

  const appendModbusWireLog = useCallback((entry: Omit<ModbusWireLogEntry, 'id'>) => {
    const full: ModbusWireLogEntry = {
      ...entry,
      id: `mw-${entry.timestamp}-${Math.random().toString(36).slice(2, 7)}`,
    };
    setModbusWireLogs((prev) => [full, ...prev.slice(0, 249)]);
  }, []);

  // IEC 62443-4-2 SL-1 Security Audit State
  const [auditRunning, setAuditRunning] = useState(false);
  const [auditProgress, setAuditProgress] = useState<AuditProgressState | null>(null);
  const [auditReport, setAuditReport] = useState<Iec62443AuditReport | null>(null);
  const [auditError, setAuditError] = useState<string | null>(null);
  const [simSecurityProfile, setSimSecurityProfile] =
    useState<SimulatorSecurityProfile>('unprotected');
  const auditAbortRef = useRef<AbortController | null>(null);

  // Pico 2 W BFI-1 Hardware Bench State
  const [bfiInfo, setBfiInfo] = useState<BfiHelloResponse | null>(null);
  const [bfiPinCheckState, setBfiPinCheckState] = useState<BfiPinCheckResult | null>(null);
  const [bfiProbing, setBfiProbing] = useState(false);
  const [bfiRunning, setBfiRunning] = useState(false);
  const [bfiProgress, setBfiProgress] = useState<BfiProgressEvent | null>(null);
  const [bfiSamples, setBfiSamples] = useState<BfiSampleEvent[]>([]);
  const [bfiResult, setBfiResult] = useState<BfiRunResult | null>(null);
  const [bfiRawLines, setBfiRawLines] = useState<string[]>([]);
  const [bfiError, setBfiError] = useState<string | null>(null);
  const [bfiAuditIntensity, setBfiAuditIntensity] = useState<BfiAuditIntensity>('standard');
  const bfiAbortRef = useRef<AbortController | null>(null);

  const activeModbusMap =
    modbusMaps.find((m) => m.id === activeModbusMapId) ||
    modbusMaps[0] ||
    DEFAULT_MODBUS_MAPS[0];

  // Frame refs & subscribers for async test scripts, plotter & modbus
  const lastFrameTimestampRef = useRef<number>(Date.now());
  const framesRef = useRef<SerialFrame[]>([]);
  const frameListenersRef = useRef<Set<(frame: SerialFrame) => void>>(new Set());
  const isConnectedRef = useRef(isConnected);
  const passiveModeRef = useRef(config.passiveMode);
  const activePlotProfileRef = useRef(activePlotProfile);
  const plotPausedRef = useRef(plotPaused);
  const plotSampleIndexRef = useRef(0);
  const activeModbusMapRef = useRef(activeModbusMap);
  const viewModeRef = useRef(viewMode);
  const baudRateRef = useRef(config.baudRate);
  const modbusQueueRef = useRef<Promise<void>>(Promise.resolve());
  const passiveModbusQueryRef = useRef<PassiveModbusMasterQuery | null>(null);
  const auditStormMuteRef = useRef(false);
  const picoAutoConnectAttemptedRef = useRef(false);
  const configRef = useRef(config);

  useEffect(() => {
    configRef.current = config;
  }, [config]);

  useEffect(() => {
    isConnectedRef.current = isConnected;
  }, [isConnected]);

  useEffect(() => {
    passiveModeRef.current = config.passiveMode;
  }, [config.passiveMode]);

  useEffect(() => {
    viewModeRef.current = viewMode;
  }, [viewMode]);

  useEffect(() => {
    baudRateRef.current = config.baudRate;
  }, [config.baudRate]);

  useEffect(() => {
    activePlotProfileRef.current = activePlotProfile;
  }, [activePlotProfile]);

  useEffect(() => {
    plotPausedRef.current = plotPaused;
  }, [plotPaused]);

  useEffect(() => {
    activeModbusMapRef.current = activeModbusMap;
  }, [activeModbusMap]);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', darkMode);
    localStorage.setItem(STORAGE_KEYS.darkMode, JSON.stringify(darkMode));
  }, [darkMode]);

  useEffect(() => {
    localStorage.setItem(STORAGE_KEYS.macros, JSON.stringify(macros));
  }, [macros]);

  useEffect(() => {
    localStorage.setItem(STORAGE_KEYS.scripts, JSON.stringify(scripts));
  }, [scripts]);

  useEffect(() => {
    localStorage.setItem(STORAGE_KEYS.sessions, JSON.stringify(savedSessions));
  }, [savedSessions]);

  useEffect(() => {
    localStorage.setItem(STORAGE_KEYS.plotProfiles, JSON.stringify(plotProfiles));
  }, [plotProfiles]);

  useEffect(() => {
    localStorage.setItem(STORAGE_KEYS.modbusMaps, JSON.stringify(modbusMaps));
  }, [modbusMaps]);

  const processFramedPlotPacket = useCallback((packet: FramedPacket) => {
    if (plotPausedRef.current) return;
    const decoded = decodeFramedPacket(packet.bytes, activePlotProfileRef.current.decoder);
    if (!decoded) return;
    plotSampleIndexRef.current += 1;
    const pt: PlotSamplePoint = {
      sampleIndex: plotSampleIndexRef.current,
      timestamp: packet.timestamp,
      values: decoded,
    };
    setPlotSamples((prev) => [...prev.slice(-3999), pt]);
  }, []);

  const plotFramerRef = useRef<StreamFramer | null>(null);
  if (!plotFramerRef.current) {
    plotFramerRef.current = new StreamFramer(activePlotProfile.framing, processFramedPlotPacket);
  }

  const appendFrame = useCallback(
    (partial: Omit<SerialFrame, 'id' | 'timestamp' | 'deltaMs'>) => {
      const now = Date.now();
      const deltaMs = framesRef.current.length === 0 ? 0 : now - lastFrameTimestampRef.current;
      lastFrameTimestampRef.current = now;

      const frame: SerialFrame = {
        ...partial,
        id: `${now}-${Math.random().toString(36).slice(2, 8)}`,
        timestamp: now,
        deltaMs,
      };

      if (!auditStormMuteRef.current || frame.direction === 'SYS') {
        framesRef.current = [...framesRef.current.slice(-1499), frame];
        setFrames(framesRef.current);

        if (
          frame.direction !== 'SYS' &&
          viewModeRef.current !== 'modbus' &&
          viewModeRef.current !== 'plotter'
        ) {
          vtRef.current.writeBytes(frame.bytes);
          setVtScreen(vtRef.current.getSnapshot());
        }
      }

      if ((frame.direction === 'RX' || frame.direction === 'BUS') && plotFramerRef.current) {
        const packets = plotFramerRef.current.pushBytes(frame.bytes, frame.timestamp);
        for (const pkt of packets) {
          processFramedPlotPacket(pkt);
        }
      }

      if (passiveModeRef.current && (frame.direction === 'BUS' || frame.direction === 'RX')) {
        const masterQuery = parsePassiveMasterReadRequest(frame.bytes, frame.timestamp);
        if (masterQuery) {
          passiveModbusQueryRef.current = masterQuery;
        } else if (passiveModbusQueryRef.current) {
          const query = passiveModbusQueryRef.current;
          if (frame.timestamp - query.timestamp <= 600) {
            const decoded = decodePassiveResponseWithQuery(
              query,
              frame.bytes,
              activeModbusMapRef.current,
              frame.timestamp
            );
            if (decoded && Object.keys(decoded).length > 0) {
              setModbusLiveValues((prev) => ({ ...prev, ...decoded }));
              setModbusPollStats((prev) => ({
                ...prev,
                okCount: prev.okCount + 1,
                lastLatencyMs: Math.max(1, frame.timestamp - query.timestamp),
                lastPollAt: frame.timestamp,
              }));
              passiveModbusQueryRef.current = null;
            }
          } else {
            passiveModbusQueryRef.current = null;
          }
        }
      }

      for (const listener of frameListenersRef.current) {
        listener(frame);
      }
    },
    [processFramedPlotPacket]
  );

  // Transport manager setup
  const transportRef = useRef<SerialTransportManager | null>(null);
  if (!transportRef.current) {
    transportRef.current = new SerialTransportManager({
      onData: (packet) => {
        const text = formatAsciiPrintable(packet.bytes);
        const decodedHint = decodeProtocolHint(packet.bytes);
        appendFrame({
          direction: packet.direction,
          bytes: packet.bytes,
          text,
          busNode: packet.busNode,
          decodedHint,
        });
      },
      onError: (message) => {
        appendFrame({
          direction: 'SYS',
          bytes: [],
          text: `Port error: ${message}`,
        });
      },
      onClose: () => {
        setIsConnected(false);
        setActiveRepeatMacroId(null);
        setBfiInfo(null);
        setBfiPinCheckState(null);
        setBfiRunning(false);
        appendFrame({
          direction: 'SYS',
          bytes: [],
          text: 'Serial port closed.',
        });
      },
    });
  }

  const refreshPorts = useCallback(async () => {
    const transport = transportRef.current;
    if (!transport) return;
    const list = await transport.listAvailablePorts();
    setPorts(list);

    if (list.length === 0) {
      setSelectedPortId('');
      return;
    }

    const picoAppliancePort = list.find((p) => p.transport === 'websocket');
    if (transport.isPicoApplianceOrigin() && picoAppliancePort && !picoAutoConnectAttemptedRef.current) {
      picoAutoConnectAttemptedRef.current = true;
      setSelectedPortId(picoAppliancePort.id);
      setViewMode('modbus');
      setModbusPolling(false);
      setIsConnecting(true);
      try {
        await transport.connect(picoAppliancePort, configRef.current);
        setIsConnected(true);
        appendFrame({
          direction: 'SYS',
          bytes: [],
          text: `Connected directly to Pico 2 W appliance (${picoAppliancePort.wsUrl || 'ws://192.168.7.1/ws'}).`,
        });
        window.setTimeout(() => {
          void handleProbeBfi();
        }, 80);
      } catch (err) {
        appendFrame({
          direction: 'SYS',
          bytes: [],
          text: `Auto-connect to Pico 2 W failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      } finally {
        setIsConnecting(false);
      }
      return;
    }

    if (!list.some((p) => p.id === selectedPortId)) {
      setSelectedPortId(list[0].id);
    }
  }, [appendFrame, selectedPortId]);

  useEffect(() => {
    void refreshPorts();
  }, [refreshPorts]);

  // Clean up repeat timers, framer & transport on unmount
  useEffect(() => {
    return () => {
      if (repeatTimerRef.current) window.clearInterval(repeatTimerRef.current);
      plotFramerRef.current?.reset();
      void transportRef.current?.disconnect();
    };
  }, []);

  const selectedPort = ports.find((p) => p.id === selectedPortId) || ports[0] || null;

  const handleSelectPort = (portId: string) => {
    setSelectedPortId(portId);
    const descriptor = ports.find((p) => p.id === portId);
    if (descriptor?.transport === 'websocket') {
      setViewMode('modbus');
      setModbusPolling(false);
    } else if (descriptor?.simulatorProfile === 'vt100-shell') {
      setViewMode('vt100');
    } else if (descriptor?.simulatorProfile === 'telemetry-stream') {
      setViewMode('plotter');
      if (plotProfiles.some((p) => p.id === 'preset-space-3ch')) {
        setActivePlotProfileId('preset-space-3ch');
        plotFramerRef.current?.setConfig(
          (plotProfiles.find((p) => p.id === 'preset-space-3ch') ?? DEFAULT_PLOT_PROFILES[0]).framing
        );
      }
    } else if (descriptor?.simulatorProfile === 'rs485-modbus') {
      setViewMode('packet');
    } else if (descriptor?.simulatorProfile === 'modbus-relay') {
      setViewMode('modbus');
      if (modbusMaps.some((m) => m.id === 'generic-3ph-monitor')) {
        setActiveModbusMapId('generic-3ph-monitor');
      }
      setModbusPolling(true);
    } else if (descriptor?.simulatorProfile === 'bfi-pico2w') {
      setViewMode('modbus');
      setModbusPolling(false);
    }
  };

  const handleUpdateConfig = (partial: Partial<SerialPortConfig>) => {
    setConfig((prev) => {
      const next = { ...prev, ...partial };
      if (partial.passiveMode !== undefined && isConnected) {
        transportRef.current?.setPassiveMode(partial.passiveMode);
        appendFrame({
          direction: 'SYS',
          bytes: [],
          text: partial.passiveMode
            ? 'Passive RS-485 listen mode enabled (TX locked, RTS/DE de-asserted).'
            : 'Passive RS-485 listen mode disabled (TX unlocked).',
        });
        if (partial.passiveMode && repeatTimerRef.current) {
          window.clearInterval(repeatTimerRef.current);
          repeatTimerRef.current = null;
          setActiveRepeatMacroId(null);
        }
      }
      return next;
    });
  };

  const handleConnectToggle = async () => {
    const transport = transportRef.current;
    if (!transport || !selectedPort) return;

    if (isConnected) {
      if (repeatTimerRef.current) {
        window.clearInterval(repeatTimerRef.current);
        repeatTimerRef.current = null;
      }
      bfiAbortRef.current?.abort();
      setActiveRepeatMacroId(null);
      setBfiInfo(null);
      setBfiPinCheckState(null);
      setBfiRunning(false);
      await transport.disconnect();
      setIsConnected(false);
      appendFrame({
        direction: 'SYS',
        bytes: [],
        text: `Disconnected from ${selectedPort.label}.`,
      });
      return;
    }

    setIsConnecting(true);
    setLoadedSession(null);
    setBfiInfo(null);
    setBfiPinCheckState(null);
    setBfiError(null);
    try {
      await transport.connect(selectedPort, config);
      setIsConnected(true);
      appendFrame({
        direction: 'SYS',
        bytes: [],
        text:
          selectedPort.transport === 'websocket'
            ? `Connected to ${selectedPort.label} over USB WebSocket bridge.`
            : `Connected to ${selectedPort.label} at ${config.baudRate} ${config.dataBits}${config.parity[0].toUpperCase()}${config.stopBits}${config.passiveMode ? ' (Passive RS-485 Listen)' : ''}.`,
      });
      if (
        (selectedPort.simulatorProfile === 'bfi-pico2w' || selectedPort.transport === 'websocket') &&
        !config.passiveMode
      ) {
        window.setTimeout(() => {
          void handleProbeBfi();
        }, 80);
      }
    } catch (err) {
      appendFrame({
        direction: 'SYS',
        bytes: [],
        text: `Connection failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setIsConnecting(false);
    }
  };

  const handleRequestWebSerial = async () => {
    const transport = transportRef.current;
    if (!transport) return;
    setIsConnecting(true);
    setLoadedSession(null);
    try {
      const descriptor = await transport.requestAndConnectWebSerial(config);
      setPorts((prev) => [descriptor, ...prev.filter((p) => p.transport !== 'webserial')]);
      setSelectedPortId(descriptor.id);
      setIsConnected(true);
      appendFrame({
        direction: 'SYS',
        bytes: [],
        text: `Connected via Web Serial API at ${config.baudRate} bps.`,
      });
    } catch (err) {
      if (err instanceof Error && err.name === 'NotFoundError') return; // User canceled picker
      appendFrame({
        direction: 'SYS',
        bytes: [],
        text: `Web Serial error: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setIsConnecting(false);
    }
  };

  const sendBytesToPort = useCallback(
    async (bytes: number[]) => {
      const transport = transportRef.current;
      if (!transport) throw new Error('Transport unavailable');
      await transport.writeBytes(bytes);

      // In VT100 mode, the remote shell echoes characters back, so avoid double-printing local echo in VT100
      // Still log TX in packet monitor!
      const now = Date.now();
      const deltaMs = framesRef.current.length === 0 ? 0 : now - lastFrameTimestampRef.current;
      lastFrameTimestampRef.current = now;
      const frame: SerialFrame = {
        id: `${now}-${Math.random().toString(36).slice(2, 8)}`,
        timestamp: now,
        deltaMs,
        direction: 'TX',
        bytes,
        text: formatAsciiPrintable(bytes),
        decodedHint: decodeProtocolHint(bytes),
      };
      if (!auditStormMuteRef.current) {
        framesRef.current = [...framesRef.current.slice(-1499), frame];
        setFrames(framesRef.current);
      }
      for (const listener of frameListenersRef.current) {
        listener(frame);
      }
    },
    []
  );

  const handleClear = () => {
    framesRef.current = [];
    setFrames([]);
    vtRef.current.reset();
    setVtScreen(vtRef.current.getSnapshot());
    plotFramerRef.current?.reset();
    setLoadedSession(null);
  };

  // Sync framer when active plot profile changes
  const handleSelectPlotProfile = (profileId: string) => {
    setActivePlotProfileId(profileId);
    const found = plotProfiles.find((p) => p.id === profileId);
    if (found) {
      plotFramerRef.current?.setConfig(found.framing);
    }
    setPlotSamples([]);
    plotSampleIndexRef.current = 0;
  };

  const handleSavePlotProfile = (updated: PlotProfile, createNew = false) => {
    if (createNew) {
      setPlotProfiles((prev) => [updated, ...prev]);
      setActivePlotProfileId(updated.id);
    } else {
      setPlotProfiles((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
    }
    plotFramerRef.current?.setConfig(updated.framing);
    setPlotSamples([]);
    plotSampleIndexRef.current = 0;
    setPlotConfigOpen(false);
  };

  const handleAutoDetectPlot = () => {
    const recentBytes = framesRef.current
      .filter((f) => f.direction === 'RX' || f.direction === 'BUS')
      .slice(-15)
      .map((f) => f.bytes);
    const detected = autoDetectProfileFromSamples(recentBytes);
    if (!detected) {
      appendFrame({
        direction: 'SYS',
        bytes: [],
        text: 'Plot Auto-Detect: no recognizable numeric, JSON, COBS, or Modbus RTU frames found in recent traffic.',
      });
      return;
    }

    setPlotProfiles((prev) => [detected, ...prev]);
    setActivePlotProfileId(detected.id);
    plotFramerRef.current?.setConfig(detected.framing);

    // Replay recent frames through the newly detected framer/decoder for instant preview
    const replayFramer = new StreamFramer(detected.framing);
    const replayedPoints: PlotSamplePoint[] = [];
    let idx = 0;
    for (const f of framesRef.current.slice(-150)) {
      if (f.direction !== 'RX' && f.direction !== 'BUS') continue;
      const pkts = replayFramer.pushBytes(f.bytes, f.timestamp);
      for (const pkt of pkts) {
        const vals = decodeFramedPacket(pkt.bytes, detected.decoder);
        if (vals) {
          idx++;
          replayedPoints.push({ sampleIndex: idx, timestamp: pkt.timestamp, values: vals });
        }
      }
    }
    plotSampleIndexRef.current = idx;
    setPlotSamples(replayedPoints);
  };

  // Periodic Poll timer for Plotter profiles configured with acquisition.mode === 'poll'
  useEffect(() => {
    if (
      viewMode !== 'plotter' ||
      !isConnected ||
      config.passiveMode ||
      activePlotProfile.acquisition.mode !== 'poll'
    ) {
      return;
    }

    const pollCfg = activePlotProfile.acquisition;
    const sendPoll = () => {
      if (!isConnectedRef.current || passiveModeRef.current) return;
      let bytes: number[] = [];
      if (pollCfg.tx.format === 'hex') {
        const parsed = parseHexInput(pollCfg.tx.payload);
        if (!parsed.valid || parsed.bytes.length === 0) return;
        bytes = parsed.bytes;
        if (pollCfg.tx.appendModbusCrc) {
          const [lo, hi] = computeModbusCrc16(bytes);
          bytes = [...bytes, lo, hi];
        }
      } else {
        bytes = encodeAsciiWithLineEnding(pollCfg.tx.payload, pollCfg.tx.lineEnding || 'cr');
      }
      void sendBytesToPort(bytes).catch(() => {});
    };

    const intervalMs = Math.max(50, pollCfg.intervalMs || 400);
    const t0 = window.setTimeout(sendPoll, 80);
    const timer = window.setInterval(sendPoll, intervalMs);
    return () => {
      window.clearTimeout(t0);
      window.clearInterval(timer);
    };
  }, [viewMode, isConnected, config.passiveMode, activePlotProfile, sendBytesToPort]);

  // Serialized Modbus RTU exchange helper (prevents RS-485 TX collisions)
  const runModbusTransaction = useCallback(async (task: () => Promise<void>) => {
    const prev = modbusQueueRef.current;
    let release!: () => void;
    modbusQueueRef.current = new Promise<void>((res) => {
      release = res;
    });
    await prev.catch(() => {});
    try {
      await task();
    } finally {
      release();
    }
  }, []);

  const awaitModbusReplyWithRaw = useCallback(
    <T extends { kind: string }>(
      timeoutMs: number,
      evaluator: (accumulated: number[]) => T | null
    ): Promise<{ parsed: T | null; rawBytes: number[] }> => {
      return new Promise((resolve) => {
        const buffer: number[] = [];
        let settled = false;
        let timer = 0;

        const finish = (parsed: T | null) => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timer);
          frameListenersRef.current.delete(onFrame);
          resolve({ parsed, rawBytes: [...buffer] });
        };

        const onFrame = (frame: SerialFrame) => {
          if (frame.direction !== 'RX' && frame.direction !== 'BUS') return;
          buffer.push(...frame.bytes);
          const candidate = evaluator(buffer);
          if (candidate) {
            finish(candidate);
          }
        };

        frameListenersRef.current.add(onFrame);
        timer = window.setTimeout(() => finish(null), Math.max(20, timeoutMs));
      });
    },
    []
  );

  const pollModbusOnce = useCallback(async () => {
    if (!isConnectedRef.current || passiveModeRef.current) return;
    const map = activeModbusMapRef.current;
    const batches = planModbusPollBatches(map);

    await runModbusTransaction(async () => {
      for (const batch of batches) {
        if (!isConnectedRef.current || passiveModeRef.current) break;
        const reqBytes = buildModbusReadRequest(
          batch.slaveId,
          batch.table,
          batch.startAddress,
          batch.quantity
        );
        const txHex = formatHexBytes(reqBytes);
        const targetLabel = `${batch.table.toUpperCase()} ${formatModbusAddressHex(batch.startAddress)}–${formatModbusAddressHex(batch.startAddress + batch.quantity - 1)} (${batch.quantity})`;
        const startTs = Date.now();
        const waitPromise = awaitModbusReplyWithRaw(map.responseTimeoutMs, (acc) => {
          const parsed = parseModbusReadResponse(acc, batch.slaveId, batch.fc, batch.quantity);
          if (parsed.kind === 'invalid') return null;
          return parsed;
        });

        try {
          await sendBytesToPort(reqBytes);
        } catch (err) {
          appendModbusWireLog({
            timestamp: Date.now(),
            kind: 'poll',
            slaveId: batch.slaveId,
            fc: batch.fc,
            targetLabel,
            status: 'tx_error',
            statusDetail: err instanceof Error ? err.message : 'TX failed',
            latencyMs: Date.now() - startTs,
            txHex,
            rxHex: '',
          });
          break;
        }

        const { parsed, rawBytes } = await waitPromise;
        const latency = Date.now() - startTs;
        const rxHex = formatHexBytes(rawBytes);

        const markBatchError = (errorText: string) => {
          const now = Date.now();
          setModbusLiveValues((prev) => {
            const next = { ...prev };
            for (const entry of batch.entries) {
              const existing = prev[entry.id];
              next[entry.id] = existing
                ? { ...existing, updatedAt: now, severity: 'fault', errorText }
                : {
                    entryId: entry.id,
                    updatedAt: now,
                    rawHex: '—',
                    displayValue: errorText,
                    severity: 'fault',
                    errorText,
                  };
            }
            return next;
          });
        };

        if (!parsed) {
          const detail =
            rawBytes.length > 0
              ? `Timeout (partial/unexpected ${rawBytes.length} B rx)`
              : 'Timeout (0 B rx)';
          setModbusPollStats((prev) => ({
            ...prev,
            timeoutCount: prev.timeoutCount + 1,
          }));
          appendModbusWireLog({
            timestamp: Date.now(),
            kind: 'poll',
            slaveId: batch.slaveId,
            fc: batch.fc,
            targetLabel,
            status: 'timeout',
            statusDetail: detail,
            latencyMs: latency,
            txHex,
            rxHex,
          });
          markBatchError(rawBytes.length > 0 ? `Timeout (${rawBytes.length} B rx)` : 'Timeout (no reply)');
        } else if (parsed.kind === 'crc_error') {
          setModbusPollStats((prev) => ({
            ...prev,
            crcErrorCount: prev.crcErrorCount + 1,
          }));
          appendModbusWireLog({
            timestamp: Date.now(),
            kind: 'poll',
            slaveId: batch.slaveId,
            fc: batch.fc,
            targetLabel,
            status: 'crc_error',
            statusDetail: 'CRC-16 Mismatch',
            latencyMs: latency,
            txHex,
            rxHex,
          });
          markBatchError('CRC-16 Mismatch');
        } else if (parsed.kind === 'exception') {
          const excHex =
            parsed.exceptionCode !== undefined
              ? `0x${parsed.exceptionCode.toString(16).toUpperCase().padStart(2, '0')}`
              : '';
          const excDetail = parsed.exceptionMessage
            ? excHex
              ? `Exception ${excHex} · ${parsed.exceptionMessage}`
              : parsed.exceptionMessage
            : 'Modbus Exception';
          setModbusPollStats((prev) => ({
            ...prev,
            exceptionCount: prev.exceptionCount + 1,
            lastLatencyMs: latency,
          }));
          appendModbusWireLog({
            timestamp: Date.now(),
            kind: 'poll',
            slaveId: batch.slaveId,
            fc: batch.fc,
            targetLabel,
            status: 'exception',
            statusDetail: excDetail,
            latencyMs: latency,
            txHex,
            rxHex,
          });
          markBatchError(excDetail);
        } else {
          const decoded = decodeBatchResponseValues(
            batch,
            parsed,
            map.defaultWordOrder,
            Date.now()
          );
          setModbusLiveValues((prev) => ({ ...prev, ...decoded }));
          setModbusPollStats((prev) => ({
            ...prev,
            okCount: prev.okCount + 1,
            lastLatencyMs: latency,
            lastPollAt: Date.now(),
          }));
          appendModbusWireLog({
            timestamp: Date.now(),
            kind: 'poll',
            slaveId: batch.slaveId,
            fc: batch.fc,
            targetLabel,
            status: 'ok',
            statusDetail: `OK (${rawBytes.length} B rx)`,
            latencyMs: latency,
            txHex,
            rxHex,
          });
        }

        const baud = baudRateRef.current || 115200;
        const interBatchDelayMs =
          baud >= 57600 ? 4 : baud >= 19200 ? 6 : baud >= 9600 ? 10 : 18;
        const postBatchWaitMs = !parsed
          ? Math.max(12, interBatchDelayMs * 2)
          : interBatchDelayMs;
        await new Promise((r) => window.setTimeout(r, postBatchWaitMs));
      }
    });
  }, [appendModbusWireLog, awaitModbusReplyWithRaw, runModbusTransaction, sendBytesToPort]);

  // Periodic Modbus polling loop
  useEffect(() => {
    if (
      viewMode !== 'modbus' ||
      !modbusPolling ||
      !isConnected ||
      config.passiveMode
    ) {
      return;
    }

    let cancelled = false;
    let timer = 0;

    const tick = async () => {
      if (cancelled) return;
      const cycleStart = Date.now();
      await pollModbusOnce();
      if (!cancelled) {
        const targetPeriodMs = Math.max(10, activeModbusMapRef.current.pollIntervalMs || 750);
        const elapsedMs = Date.now() - cycleStart;
        const nextDelayMs = Math.max(5, targetPeriodMs - elapsedMs);
        timer = window.setTimeout(() => void tick(), nextDelayMs);
      }
    };

    timer = window.setTimeout(() => void tick(), 90);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [viewMode, modbusPolling, isConnected, config.passiveMode, activeModbusMap.id, pollModbusOnce]);

  const handleModbusWriteCoil = async (entry: ModbusRegisterEntry, value: boolean) => {
    if (!isConnectedRef.current || passiveModeRef.current) return;
    const map = activeModbusMapRef.current;
    const sid = entry.slaveId ?? map.slaveId;
    setModbusWriteBusyId(entry.id);
    setModbusWriteNotice(null);

    await runModbusTransaction(async () => {
      const req = buildModbusWriteSingleCoilRequest(sid, entry.address, value);
      const txHex = formatHexBytes(req);
      const targetLabel = `${entry.meaning} (${formatModbusAddressHex(entry.address)})`;
      const startTs = Date.now();
      const waitPromise = awaitModbusReplyWithRaw(map.responseTimeoutMs, (acc) => {
        const ack = parseModbusWriteAck(acc, sid, 0x05);
        return ack.kind === 'invalid' ? null : ack;
      });
      try {
        await sendBytesToPort(req);
        const { parsed: ack, rawBytes } = await waitPromise;
        const latency = Date.now() - startTs;
        const rxHex = formatHexBytes(rawBytes);

        if (!ack) {
          const detail =
            rawBytes.length > 0
              ? `Timeout (partial/unexpected ${rawBytes.length} B rx)`
              : 'Timeout (0 B rx)';
          setModbusPollStats((prev) => ({ ...prev, timeoutCount: prev.timeoutCount + 1 }));
          appendModbusWireLog({
            timestamp: Date.now(),
            kind: 'write',
            slaveId: sid,
            fc: 0x05,
            targetLabel,
            status: 'timeout',
            statusDetail: detail,
            latencyMs: latency,
            txHex,
            rxHex,
          });
          setModbusWriteNotice({ ok: false, message: `Write timeout (${entry.meaning})` });
        } else if (ack.kind === 'ok') {
          setModbusPollStats((prev) => ({
            ...prev,
            okCount: prev.okCount + 1,
            lastLatencyMs: latency,
          }));
          appendModbusWireLog({
            timestamp: Date.now(),
            kind: 'write',
            slaveId: sid,
            fc: 0x05,
            targetLabel,
            status: 'ok',
            statusDetail: `Write ${value ? 'ON' : 'OFF'} acknowledged`,
            latencyMs: latency,
            txHex,
            rxHex,
          });
          setModbusWriteNotice({
            ok: true,
            message: `${entry.meaning} → ${value ? 'ON' : 'OFF'}`,
          });
        } else if (ack.kind === 'crc_error') {
          setModbusPollStats((prev) => ({ ...prev, crcErrorCount: prev.crcErrorCount + 1 }));
          appendModbusWireLog({
            timestamp: Date.now(),
            kind: 'write',
            slaveId: sid,
            fc: 0x05,
            targetLabel,
            status: 'crc_error',
            statusDetail: 'CRC-16 Mismatch',
            latencyMs: latency,
            txHex,
            rxHex,
          });
          setModbusWriteNotice({
            ok: false,
            message: 'Write reply failed CRC-16 check',
          });
        } else {
          const excHex =
            ack.exceptionCode !== undefined
              ? `0x${ack.exceptionCode.toString(16).toUpperCase().padStart(2, '0')}`
              : '';
          const detail = ack.exceptionMessage
            ? excHex
              ? `Exception ${excHex} · ${ack.exceptionMessage}`
              : ack.exceptionMessage
            : `Write rejected (${ack.kind})`;
          setModbusPollStats((prev) => ({ ...prev, exceptionCount: prev.exceptionCount + 1 }));
          appendModbusWireLog({
            timestamp: Date.now(),
            kind: 'write',
            slaveId: sid,
            fc: 0x05,
            targetLabel,
            status: 'exception',
            statusDetail: detail,
            latencyMs: latency,
            txHex,
            rxHex,
          });
          setModbusWriteNotice({
            ok: false,
            message: detail,
          });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Write failed';
        appendModbusWireLog({
          timestamp: Date.now(),
          kind: 'write',
          slaveId: sid,
          fc: 0x05,
          targetLabel,
          status: 'tx_error',
          statusDetail: msg,
          latencyMs: Date.now() - startTs,
          txHex,
          rxHex: '',
        });
        setModbusWriteNotice({
          ok: false,
          message: msg,
        });
      } finally {
        setModbusWriteBusyId(null);
      }
    });

    await pollModbusOnce();
  };

  const handleModbusWriteRegister = async (entry: ModbusRegisterEntry, rawInput: string) => {
    if (!isConnectedRef.current || passiveModeRef.current) return;
    const map = activeModbusMapRef.current;
    const encoded = encodeModbusEntryWriteWords(entry, rawInput, map.defaultWordOrder);
    if (!encoded.ok) {
      setModbusWriteNotice({ ok: false, message: encoded.error });
      return;
    }

    const sid = entry.slaveId ?? map.slaveId;
    const isSingle = encoded.words.length === 1;
    const expectedFc = isSingle ? 0x06 : 0x10;

    setModbusWriteBusyId(entry.id);
    setModbusWriteNotice(null);

    await runModbusTransaction(async () => {
      const req = isSingle
        ? buildModbusWriteSingleRegisterRequest(sid, entry.address, encoded.words[0])
        : buildModbusWriteMultipleRegistersRequest(sid, entry.address, encoded.words);
      const txHex = formatHexBytes(req);
      const targetLabel = `${entry.meaning} (${formatModbusAddressHex(entry.address)})`;
      const startTs = Date.now();
      const waitPromise = awaitModbusReplyWithRaw(map.responseTimeoutMs, (acc) => {
        const ack = parseModbusWriteAck(acc, sid, expectedFc);
        return ack.kind === 'invalid' ? null : ack;
      });
      try {
        await sendBytesToPort(req);
        const { parsed: ack, rawBytes } = await waitPromise;
        const latency = Date.now() - startTs;
        const rxHex = formatHexBytes(rawBytes);

        if (!ack) {
          const detail =
            rawBytes.length > 0
              ? `Timeout (partial/unexpected ${rawBytes.length} B rx)`
              : 'Timeout (0 B rx)';
          setModbusPollStats((prev) => ({ ...prev, timeoutCount: prev.timeoutCount + 1 }));
          appendModbusWireLog({
            timestamp: Date.now(),
            kind: 'write',
            slaveId: sid,
            fc: expectedFc,
            targetLabel,
            status: 'timeout',
            statusDetail: detail,
            latencyMs: latency,
            txHex,
            rxHex,
          });
          setModbusWriteNotice({ ok: false, message: `Write timeout (${entry.meaning})` });
        } else if (ack.kind === 'ok') {
          setModbusPollStats((prev) => ({
            ...prev,
            okCount: prev.okCount + 1,
            lastLatencyMs: latency,
          }));
          appendModbusWireLog({
            timestamp: Date.now(),
            kind: 'write',
            slaveId: sid,
            fc: expectedFc,
            targetLabel,
            status: 'ok',
            statusDetail: `Wrote ${rawInput.trim()}`,
            latencyMs: latency,
            txHex,
            rxHex,
          });
          setModbusWriteNotice({
            ok: true,
            message: `Wrote ${rawInput.trim()} to ${entry.meaning}`,
          });
        } else if (ack.kind === 'crc_error') {
          setModbusPollStats((prev) => ({ ...prev, crcErrorCount: prev.crcErrorCount + 1 }));
          appendModbusWireLog({
            timestamp: Date.now(),
            kind: 'write',
            slaveId: sid,
            fc: expectedFc,
            targetLabel,
            status: 'crc_error',
            statusDetail: 'CRC-16 Mismatch',
            latencyMs: latency,
            txHex,
            rxHex,
          });
          setModbusWriteNotice({
            ok: false,
            message: 'Write reply failed CRC-16 check',
          });
        } else {
          const excHex =
            ack.exceptionCode !== undefined
              ? `0x${ack.exceptionCode.toString(16).toUpperCase().padStart(2, '0')}`
              : '';
          const detail = ack.exceptionMessage
            ? excHex
              ? `Exception ${excHex} · ${ack.exceptionMessage}`
              : ack.exceptionMessage
            : `Write rejected (${ack.kind})`;
          setModbusPollStats((prev) => ({ ...prev, exceptionCount: prev.exceptionCount + 1 }));
          appendModbusWireLog({
            timestamp: Date.now(),
            kind: 'write',
            slaveId: sid,
            fc: expectedFc,
            targetLabel,
            status: 'exception',
            statusDetail: detail,
            latencyMs: latency,
            txHex,
            rxHex,
          });
          setModbusWriteNotice({
            ok: false,
            message: detail,
          });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Write failed';
        appendModbusWireLog({
          timestamp: Date.now(),
          kind: 'write',
          slaveId: sid,
          fc: expectedFc,
          targetLabel,
          status: 'tx_error',
          statusDetail: msg,
          latencyMs: Date.now() - startTs,
          txHex,
          rxHex: '',
        });
        setModbusWriteNotice({
          ok: false,
          message: msg,
        });
      } finally {
        setModbusWriteBusyId(null);
      }
    });

    await pollModbusOnce();
  };

  const handleChangeSimSecurityProfile = (profile: SimulatorSecurityProfile) => {
    setSimSecurityProfile(profile);
    transportRef.current?.setModbusSimSecurityProfile(profile);
  };

  const awaitRawModbusReply = useCallback(
    (
      timeoutMs: number,
      isCompleteFrame: (acc: number[]) => boolean,
      signal?: AbortSignal
    ): Promise<number[] | null> => {
      return new Promise((resolve) => {
        if (signal?.aborted) {
          resolve(null);
          return;
        }
        const buffer: number[] = [];
        let settled = false;
        let timer = 0;

        const finish = (res: number[] | null) => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timer);
          frameListenersRef.current.delete(onFrame);
          signal?.removeEventListener('abort', onAbort);
          resolve(res);
        };

        const onAbort = () => finish(null);

        const onFrame = (frame: SerialFrame) => {
          if (frame.direction !== 'RX' && frame.direction !== 'BUS') return;
          buffer.push(...frame.bytes);
          if (isCompleteFrame(buffer)) {
            finish([...buffer]);
          }
        };

        signal?.addEventListener('abort', onAbort);
        frameListenersRef.current.add(onFrame);
        timer = window.setTimeout(() => finish(null), Math.max(60, timeoutMs));
      });
    },
    []
  );

  const bfiTransport = useMemo<BfiWireTransport>(
    () => ({
      sendBytes: sendBytesToPort,
      subscribeBytes: (listener) => {
        const onFrame = (frame: SerialFrame) => {
          if (frame.direction === 'RX' || frame.direction === 'BUS') {
            listener(frame.bytes);
          }
        };
        frameListenersRef.current.add(onFrame);
        return () => {
          frameListenersRef.current.delete(onFrame);
        };
      },
    }),
    [sendBytesToPort]
  );

  const appendBfiRawLine = useCallback((line: string) => {
    setBfiRawLines((prev) => [line, ...prev.slice(0, 199)]);
  }, []);

  const handleProbeBfi = async () => {
    if (!isConnectedRef.current || passiveModeRef.current || bfiProbing) return;
    setBfiProbing(true);
    setBfiError(null);
    try {
      const info = await bfiHandshake(bfiTransport, 1800);
      setBfiInfo(info);
      setModbusPolling(false);
      appendBfiRawLine(JSON.stringify(info));
    } catch (err) {
      setBfiInfo(null);
      setBfiError(err instanceof Error ? err.message : 'BFI-1 handshake failed.');
    } finally {
      setBfiProbing(false);
    }
  };

  const handleCheckBfiPins = async () => {
    if (!isConnectedRef.current || passiveModeRef.current || bfiProbing || bfiRunning) return;
    setBfiProbing(true);
    setBfiError(null);
    try {
      const pins = await bfiPinCheck(bfiTransport, 1800);
      setBfiPinCheckState(pins);
      appendBfiRawLine(JSON.stringify(pins));
    } catch (err) {
      setBfiError(err instanceof Error ? err.message : 'Pin check failed.');
    } finally {
      setBfiProbing(false);
    }
  };

  const handleRunBfiTest = async (req: BfiRunRequest) => {
    if (!isConnectedRef.current || passiveModeRef.current || bfiRunning) return;
    bfiAbortRef.current?.abort();
    const controller = new AbortController();
    bfiAbortRef.current = controller;

    setModbusPolling(false);
    setBfiRunning(true);
    setBfiError(null);
    setBfiResult(null);
    setBfiSamples([]);
    setBfiProgress({ event: 'progress', done: 0, total: req.cycles ?? 1 });

    auditStormMuteRef.current = true;
    try {
      const result = await bfiRunStressTest(
        bfiTransport,
        req,
        {
          onProgress: (p) => setBfiProgress(p),
          onSample: (s) => setBfiSamples((prev) => [...prev.slice(-499), s]),
          onRawLine: appendBfiRawLine,
        },
        controller.signal
      );
      setBfiResult(result);
    } catch (err) {
      setBfiError(err instanceof Error ? err.message : 'Hardware stress run failed.');
    } finally {
      auditStormMuteRef.current = false;
      setBfiRunning(false);
    }
  };

  const handleAbortBfiTest = () => {
    bfiAbortRef.current?.abort();
    void bfiAbort(bfiTransport).catch(() => {});
  };

  const handleRunIec62443Audit = async () => {
    if (!isConnectedRef.current || passiveModeRef.current || auditRunning) return;

    auditAbortRef.current?.abort();
    const controller = new AbortController();
    auditAbortRef.current = controller;

    setModbusPolling(false);
    setAuditRunning(true);
    setAuditError(null);
    setAuditReport(null);
    setAuditProgress({
      completed: 0,
      total: bfiInfo ? 8 : 15,
      currentName: bfiInfo
        ? `Initializing BFI-1 hardware audit on ${bfiInfo.board}...`
        : 'Initializing active probes...',
      framesSent: 0,
    });

    const portLabel = selectedPort?.label || config.portPath;
    const serialParams = `${config.baudRate} ${config.dataBits}${config.parity[0].toUpperCase()}${config.stopBits}`;

    try {
      await runModbusTransaction(async () => {
        const report = bfiInfo
          ? await runBfiHardwareAudit({
              map: activeModbusMapRef.current,
              bfiInfo,
              portLabel,
              serialConfig: config,
              transport: bfiTransport,
              intensity: bfiAuditIntensity,
              signal: controller.signal,
              onProgress: (p) => setAuditProgress(p),
              onRawLine: appendBfiRawLine,
            })
          : await runIec62443Sl1Audit({
              map: activeModbusMapRef.current,
              portLabel,
              serialParams,
              serialConfig: config,
              transport: {
                sendBytes: sendBytesToPort,
                awaitRawReply: (t, check) => awaitRawModbusReply(t, check, controller.signal),
                isAborted: () => controller.signal.aborted || !isConnectedRef.current,
                setStormMute: (muted) => {
                  auditStormMuteRef.current = muted;
                },
                logSystemEvent: (message) =>
                  appendFrame({
                    direction: 'SYS',
                    bytes: [],
                    text: message,
                  }),
              },
              onProgress: (p) => {
                setAuditProgress(p);
              },
            });
        if (!controller.signal.aborted) {
          setAuditReport(report);
        } else {
          setAuditError('Security audit aborted before completion.');
        }
      });
    } catch (err) {
      setAuditError(err instanceof Error ? err.message : 'Security audit failed.');
    } finally {
      auditStormMuteRef.current = false;
      setAuditRunning(false);
      setAuditProgress(null);
    }
  };

  const handleAbortIec62443Audit = () => {
    auditAbortRef.current?.abort();
  };

  const handleSaveSession = (name: string, notes: string) => {
    const targetFrames = loadedSession ? loadedSession.frames : frames;
    const newSession: SavedSession = {
      id: `sess-${Date.now()}`,
      name,
      savedAt: Date.now(),
      config: { ...config },
      frames: targetFrames,
      notes: notes || undefined,
    };
    setSavedSessions((prev) => [newSession, ...prev]);
    setSaveModalOpen(false);
  };

  const handleLoadSession = (session: SavedSession) => {
    setLoadedSession(session);
    vtRef.current.reset();
    for (const f of session.frames) {
      if (f.direction !== 'SYS') {
        vtRef.current.writeBytes(f.bytes);
      }
    }
    setVtScreen(vtRef.current.getSnapshot());
  };

  const handleReturnToLive = () => {
    setLoadedSession(null);
    vtRef.current.reset();
    for (const f of framesRef.current) {
      if (f.direction !== 'SYS') {
        vtRef.current.writeBytes(f.bytes);
      }
    }
    setVtScreen(vtRef.current.getSnapshot());
  };

  const handleDeleteSession = (sessionId: string) => {
    setSavedSessions((prev) => prev.filter((s) => s.id !== sessionId));
    if (loadedSession?.id === sessionId) {
      handleReturnToLive();
    }
  };

  const handleExport = (format: 'json' | 'csv' | 'txt' | 'hex') => {
    const targetFrames = loadedSession ? loadedSession.frames : frames;
    const baseName = (loadedSession?.name || 'baudelaire-session')
      .toLowerCase()
      .replace(/[^a-z0-9-_]+/g, '-');
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');

    if (format === 'json') {
      const content = exportSessionToJson({
        id: 'export',
        name: loadedSession?.name || 'Live Capture Session',
        savedAt: Date.now(),
        config,
        frames: targetFrames,
      });
      triggerFileDownload(`${baseName}-${stamp}.json`, content, 'application/json');
    } else if (format === 'csv') {
      triggerFileDownload(
        `${baseName}-${stamp}.csv`,
        exportSessionToCsv(targetFrames),
        'text/csv;charset=utf-8'
      );
    } else if (format === 'txt') {
      triggerFileDownload(
        `${baseName}-${stamp}.txt`,
        exportSessionToText(targetFrames, showTimestamps),
        'text/plain;charset=utf-8'
      );
    } else {
      triggerFileDownload(
        `${baseName}-${stamp}.hex`,
        exportSessionToHexDump(targetFrames),
        'text/plain;charset=utf-8'
      );
    }
  };

  const executeMacro = useCallback(
    async (macro: MacroItem) => {
      if (!isConnectedRef.current || passiveModeRef.current) return;
      let bytes: number[] = [];
      if (macro.format === 'hex') {
        const parsed = parseHexInput(macro.payload);
        if (!parsed.valid || parsed.bytes.length === 0) return;
        bytes = parsed.bytes;
        if (macro.appendModbusCrc) {
          const [lo, hi] = computeModbusCrc16(bytes);
          bytes = [...bytes, lo, hi];
        }
      } else {
        bytes = encodeAsciiWithLineEnding(macro.payload, macro.lineEnding);
      }

      try {
        await sendBytesToPort(bytes);
      } catch (err) {
        appendFrame({
          direction: 'SYS',
          bytes: [],
          text: `Macro error (${macro.name}): ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    },
    [appendFrame, sendBytesToPort]
  );

  const handleToggleMacroRepeat = (macro: MacroItem) => {
    if (repeatTimerRef.current) {
      window.clearInterval(repeatTimerRef.current);
      repeatTimerRef.current = null;
    }

    if (activeRepeatMacroId === macro.id) {
      setActiveRepeatMacroId(null);
      return;
    }

    const interval = macro.repeatIntervalMs > 0 ? macro.repeatIntervalMs : 1000;
    setActiveRepeatMacroId(macro.id);
    void executeMacro(macro);
    repeatTimerRef.current = window.setInterval(() => {
      void executeMacro(macro);
    }, interval);
  };

  const handleAddMacro = (macro: Omit<MacroItem, 'id'>) => {
    setMacros((prev) => [{ ...macro, id: `macro-${Date.now()}` }, ...prev]);
  };

  const handleDeleteMacro = (macroId: string) => {
    if (activeRepeatMacroId === macroId && repeatTimerRef.current) {
      window.clearInterval(repeatTimerRef.current);
      repeatTimerRef.current = null;
      setActiveRepeatMacroId(null);
    }
    setMacros((prev) => prev.filter((m) => m.id !== macroId));
  };

  // Scripting Engine Handlers
  const handleRunScript = async (script: TestScript) => {
    if (!isConnected || config.passiveMode) return;
    scriptAbortRef.current?.abort();
    const controller = new AbortController();
    scriptAbortRef.current = controller;

    setScriptLogs([]);
    setScriptStatus('running');

    const result = await runAutomatedTestScript(
      script.code,
      {
        isConnected: () => isConnectedRef.current,
        isPassiveMode: () => passiveModeRef.current,
        sendBytes: sendBytesToPort,
        getRecentFrames: () => framesRef.current,
        subscribeFrames: (listener) => {
          frameListenersRef.current.add(listener);
          return () => frameListenersRef.current.delete(listener);
        },
        onLog: (entry) => setScriptLogs((prev) => [...prev, entry]),
      },
      controller.signal
    );

    if (controller.signal.aborted) {
      setScriptStatus('aborted');
    } else {
      setScriptStatus(result.passed ? 'passed' : 'failed');
    }
  };

  const handleAbortScript = () => {
    scriptAbortRef.current?.abort();
  };

  const displayedFrames = loadedSession ? loadedSession.frames : frames;

  return (
    <div className="h-screen w-screen overflow-hidden flex flex-col bg-white dark:bg-[#0B0F17] text-slate-900 dark:text-slate-100">
      <TopBar
        isConnected={isConnected}
        isConnecting={isConnecting}
        selectedPort={selectedPort}
        config={config}
        darkMode={darkMode}
        rightPanelOpen={rightPanelOpen}
        onToggleDarkMode={() => setDarkMode((d) => !d)}
        onToggleRightPanel={() => setRightPanelOpen((o) => !o)}
        onConnectToggle={() => void handleConnectToggle()}
      />

      <div className="flex-1 min-h-0 flex">
        <LeftSidebar
          ports={ports}
          selectedPortId={selectedPortId}
          config={config}
          isConnected={isConnected}
          webSerialSupported={transportRef.current?.isWebSerialAvailable() ?? false}
          electronAvailable={transportRef.current?.isElectronAvailable() ?? false}
          savedSessions={savedSessions}
          activeLoadedSessionId={loadedSession?.id ?? null}
          onSelectPort={handleSelectPort}
          onRefreshPorts={() => void refreshPorts()}
          onRequestWebSerial={() => void handleRequestWebSerial()}
          onUpdateConfig={handleUpdateConfig}
          onLoadSession={handleLoadSession}
          onDeleteSession={handleDeleteSession}
        />

        <TerminalViewport
          frames={displayedFrames}
          vtScreen={vtScreen}
          viewMode={viewMode}
          autoScroll={autoScroll}
          showTimestamps={showTimestamps}
          passiveMode={config.passiveMode}
          isConnected={isConnected}
          loadedSessionName={loadedSession?.name ?? null}
          onSetViewMode={setViewMode}
          onToggleAutoScroll={() => setAutoScroll((a) => !a)}
          onToggleTimestamps={() => setShowTimestamps((t) => !t)}
          onDisablePassiveMode={() => handleUpdateConfig({ passiveMode: false })}
          onClear={handleClear}
          onOpenSaveModal={() => setSaveModalOpen(true)}
          onExport={handleExport}
          onSendBytes={sendBytesToPort}
          onConnectClick={() => void handleConnectToggle()}
          onReturnToLive={handleReturnToLive}
          plotterNode={
            <PlotterViewport
              profiles={plotProfiles}
              activeProfile={activePlotProfile}
              samples={plotSamples}
              xAxisMode={plotXAxisMode}
              sampleWindow={plotSampleWindow}
              timeWindowSec={plotTimeWindowSec}
              paused={plotPaused}
              isConnected={isConnected}
              passiveMode={config.passiveMode}
              darkMode={darkMode}
              onSelectProfile={handleSelectPlotProfile}
              onOpenConfig={() => setPlotConfigOpen(true)}
              onAutoDetect={handleAutoDetectPlot}
              onSetXAxisMode={setPlotXAxisMode}
              onSetSampleWindow={setPlotSampleWindow}
              onSetTimeWindowSec={setPlotTimeWindowSec}
              onTogglePause={() => setPlotPaused((p) => !p)}
              onToggleChannelVisible={(chId) => {
                setPlotProfiles((prev) =>
                  prev.map((p) => {
                    if (p.id !== activePlotProfile.id) return p;
                    return {
                      ...p,
                      decoder: {
                        ...p.decoder,
                        channels: p.decoder.channels.map((c) =>
                          c.id === chId ? { ...c, visible: c.visible === false } : c
                        ),
                      } as PlotProfile['decoder'],
                    };
                  })
                );
              }}
              onClearPlot={() => {
                setPlotSamples([]);
                plotSampleIndexRef.current = 0;
              }}
              onConnectClick={() => void handleConnectToggle()}
            />
          }
          modbusNode={
            <ModbusViewport
              maps={modbusMaps}
              activeMap={activeModbusMap}
              liveValues={modbusLiveValues}
              pollStats={modbusPollStats}
              wireLogs={modbusWireLogs}
              isPolling={modbusPolling}
              isConnected={isConnected}
              passiveMode={config.passiveMode}
              writeBusyEntryId={modbusWriteBusyId}
              writeNotice={modbusWriteNotice}
              onSelectMap={(mapId) => {
                setActiveModbusMapId(mapId);
                setModbusLiveValues({});
                setModbusWriteNotice(null);
              }}
              onImportMap={(imported) => {
                setModbusMaps((prev) => [imported, ...prev]);
                setActiveModbusMapId(imported.id);
                setModbusLiveValues({});
                setModbusWriteNotice({
                  ok: true,
                  message: `Imported "${imported.name}" (${imported.entries.length} points)`,
                });
              }}
              onUpdatePollInterval={(intervalMs) => {
                setModbusMaps((prev) =>
                  prev.map((m) =>
                    m.id === activeModbusMap.id ? { ...m, pollIntervalMs: intervalMs } : m
                  )
                );
              }}
              onOpenConfig={() => setModbusConfigOpen(true)}
              onTogglePolling={() => setModbusPolling((p) => !p)}
              onPollOnce={() => void pollModbusOnce()}
              onClearWireLogs={() => setModbusWireLogs([])}
              onWriteCoil={(entry, val) => void handleModbusWriteCoil(entry, val)}
              onWriteRegister={(entry, raw) => void handleModbusWriteRegister(entry, raw)}
              onConnectClick={() => void handleConnectToggle()}
              serialConfig={config}
              auditRunning={auditRunning}
              auditProgress={auditProgress}
              auditReport={auditReport}
              auditError={auditError}
              isModbusSimulatorActive={selectedPort?.simulatorProfile === 'modbus-relay'}
              isBfiSimulatorActive={selectedPort?.simulatorProfile === 'bfi-pico2w'}
              simSecurityProfile={simSecurityProfile}
              onChangeSimSecurityProfile={handleChangeSimSecurityProfile}
              bfiIntensity={bfiAuditIntensity}
              onChangeBfiIntensity={setBfiAuditIntensity}
              onRunAudit={() => void handleRunIec62443Audit()}
              onAbortAudit={handleAbortIec62443Audit}
              bfiInfo={bfiInfo}
              bfiPinCheck={bfiPinCheckState}
              bfiProbing={bfiProbing}
              bfiRunning={bfiRunning}
              bfiProgress={bfiProgress}
              bfiSamples={bfiSamples}
              bfiResult={bfiResult}
              bfiRawLines={bfiRawLines}
              bfiError={bfiError}
              onProbeBfi={() => void handleProbeBfi()}
              onCheckBfiPins={() => void handleCheckBfiPins()}
              onRunBfiTest={(req) => void handleRunBfiTest(req)}
              onAbortBfiTest={handleAbortBfiTest}
            />
          }
        />

        {rightPanelOpen && (
          <RightPanel
            macros={macros}
            activeRepeatMacroId={activeRepeatMacroId}
            isConnected={isConnected}
            passiveMode={config.passiveMode}
            scripts={scripts}
            selectedScriptId={selectedScriptId}
            scriptLogs={scriptLogs}
            scriptStatus={scriptStatus}
            onRunMacro={(m) => void executeMacro(m)}
            onToggleMacroRepeat={handleToggleMacroRepeat}
            onAddMacro={handleAddMacro}
            onDeleteMacro={handleDeleteMacro}
            onSelectScript={setSelectedScriptId}
            onUpdateScriptCode={(id, code) =>
              setScripts((prev) =>
                prev.map((s) => (s.id === id ? { ...s, code, updatedAt: Date.now() } : s))
              )
            }
            onCreateScript={(name) => {
              const created: TestScript = {
                id: `script-${Date.now()}`,
                name,
                description: 'Custom test script',
                updatedAt: Date.now(),
                code: `// ${name}\nport.log("Running ${name}...");\nawait port.sendHex("01 03 00 00 00 02", true);\nconst rx = await port.waitForHex("01 03", 2000);\nport.assert(rx.length > 0, "Received device reply");\n`,
              };
              setScripts((prev) => [created, ...prev]);
              setSelectedScriptId(created.id);
            }}
            onDeleteScript={(id) => {
              setScripts((prev) => {
                const next = prev.filter((s) => s.id !== id);
                if (selectedScriptId === id && next[0]) {
                  setSelectedScriptId(next[0].id);
                }
                return next;
              });
            }}
            onRunScript={(script) => void handleRunScript(script)}
            onAbortScript={handleAbortScript}
            onClearScriptLogs={() => {
              setScriptLogs([]);
              setScriptStatus('idle');
            }}
          />
        )}
      </div>

      {saveModalOpen && (
        <SaveSessionModal
          frameCount={displayedFrames.length}
          defaultName={`${selectedPort?.label.split('·')[0].trim() || 'Session'} · ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`}
          onSave={handleSaveSession}
          onClose={() => setSaveModalOpen(false)}
        />
      )}

      {plotConfigOpen && (
        <PlotConfigModal
          profile={activePlotProfile}
          latestFrame={
            [...frames].reverse().find((f) => f.direction === 'RX' || f.direction === 'BUS') ?? null
          }
          onSave={handleSavePlotProfile}
          onClose={() => setPlotConfigOpen(false)}
        />
      )}

      {modbusConfigOpen && (
        <ModbusConfigModal
          map={activeModbusMap}
          onSave={(updated, createNew) => {
            if (createNew) {
              setModbusMaps((prev) => [updated, ...prev]);
              setActiveModbusMapId(updated.id);
            } else {
              setModbusMaps((prev) => prev.map((m) => (m.id === updated.id ? updated : m)));
            }
            setModbusLiveValues({});
            setModbusConfigOpen(false);
          }}
          onClose={() => setModbusConfigOpen(false)}
        />
      )}
    </div>
  );
}
