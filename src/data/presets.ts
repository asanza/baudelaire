import type { MacroItem, TestScript } from '../types/serial';

export const STANDARD_BAUD_RATES = [
  1200,
  2400,
  4800,
  9600,
  19200,
  38400,
  57600,
  115200,
  230400,
  460800,
  921600,
];

export const DEFAULT_MACROS: MacroItem[] = [
  {
    id: 'macro-modbus-vfd',
    name: 'Read VFD Holding Regs',
    category: 'Modbus RTU',
    format: 'hex',
    payload: '01 03 00 00 00 02',
    lineEnding: 'none',
    appendModbusCrc: true,
    repeatIntervalMs: 0,
    description: 'Node 0x01 FC03 (auto CRC-16)',
  },
  {
    id: 'macro-modbus-sensor',
    name: 'Read Env Sensor Input',
    category: 'Modbus RTU',
    format: 'hex',
    payload: '02 04 00 10 00 02',
    lineEnding: 'none',
    appendModbusCrc: true,
    repeatIntervalMs: 0,
    description: 'Node 0x02 FC04 Temp & RH',
  },
  {
    id: 'macro-modbus-relay',
    name: 'Write Node 03 Coil Reg',
    category: 'Modbus RTU',
    format: 'hex',
    payload: '03 06 00 01 00 0F',
    lineEnding: 'none',
    appendModbusCrc: true,
    repeatIntervalMs: 0,
    description: 'Node 0x03 FC06 Set 0x000F',
  },
  {
    id: 'macro-vt-status',
    name: 'RTOS System Status',
    category: 'VT100 CLI',
    format: 'ascii',
    payload: 'status',
    lineEnding: 'cr',
    appendModbusCrc: false,
    repeatIntervalMs: 0,
    description: 'Query target health and UART stats',
  },
  {
    id: 'macro-vt-sensors',
    name: 'Poll Telemetry Table',
    category: 'VT100 CLI',
    format: 'ascii',
    payload: 'sensors',
    lineEnding: 'cr',
    appendModbusCrc: false,
    repeatIntervalMs: 0,
    description: 'Fetch ADC voltage & temperature',
  },
  {
    id: 'macro-scpi-idn',
    name: 'Device Identity (*IDN?)',
    category: 'Diagnostics',
    format: 'ascii',
    payload: '*IDN?',
    lineEnding: 'crlf',
    appendModbusCrc: false,
    repeatIntervalMs: 0,
    description: 'Standard instrument ID query',
  },
];

export const DEFAULT_TEST_SCRIPTS: TestScript[] = [
  {
    id: 'script-modbus-verify',
    name: 'RS-485 Modbus Register Check',
    description: 'Polls Node 0x01 and Node 0x02 with CRC-16 and verifies response headers.',
    updatedAt: Date.now(),
    code: `// Verify Node 0x01 Holding Registers & Node 0x02 Input Registers
port.log("Starting RS-485 Modbus RTU verification...");

// Send FC03 to Node 0x01 (auto-appends CRC-16)
await port.sendHex("01 03 00 00 00 02", true);
const r1 = await port.waitForHex("01 03 04", 2500);
port.assert(r1.includes("01 03 04"), "Node 0x01 returned 4-byte FC03 payload");

await port.sleep(150);

// Send FC04 to Node 0x02
await port.sendHex("02 04 00 10 00 02", true);
const r2 = await port.waitForHex("02 04 04", 2500);
port.assert(r2.includes("02 04 04"), "Node 0x02 returned 4-byte FC04 telemetry");

port.log("All Modbus RTU checks passed.");`,
  },
  {
    id: 'script-vt100-smoke',
    name: 'VT100 Shell Smoke Test',
    description: 'Tests interactive RTOS CLI responses over the VT100 serial console.',
    updatedAt: Date.now(),
    code: `// Automated CLI verification for STM32 VT100 Console
port.log("Checking RTOS version and status...");

await port.sendAscii("version", "cr");
const ver = await port.waitForText("STM32H7-TelemetryOS", 2000);
port.assert(ver.includes("FreeRTOS"), "Firmware banner reported FreeRTOS kernel");

await port.sleep(100);

await port.sendAscii("status", "cr");
const status = await port.waitForText("System Nominal", 2000);
port.assert(status.includes("UART1:"), "Status output includes UART1 telemetry");`,
  },
  {
    id: 'script-loopback-stress',
    name: 'Hex Frame Loopback Test',
    description: 'Sends test byte frames and verifies exact byte-for-byte echo.',
    updatedAt: Date.now(),
    code: `// Loopback integrity test (select Loopback Test Port or hardware TX-RX jumper)
const testFrames = ["AA 55 01 02 03", "DE AD BE EF", "01 06 00 01 00 FF"];

for (const frame of testFrames) {
  await port.sendHex(frame, false);
  const rx = await port.waitForHex(frame, 1500);
  port.assert(rx.includes(frame), "Loopback matched frame: " + frame);
  await port.sleep(80);
}
port.log("Loopback integrity verified across 3 frames.");`,
  },
];
