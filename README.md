# Baudelaire

**Baudelaire** is a desktop and browser-based industrial serial workbench for RS-485 bus monitoring, VT100 terminal emulation, raw ASCII/Hex inspection, real-time numeric telemetry plotting, Modbus RTU register/coil mapping, and automated **IEC 62443-4-2 (SL-1)** Modbus RTU security auditing.

---

## Key Capabilities

- **Multi-Transport Serial Engine:** Native hardware UART/RS-485 via Electron (`serialport`), browser hardware access via Web Serial API, and built-in virtual hardware simulators in `--dev` mode.
- **Packet Monitor & Raw Terminal:** Structured TX/RX/BUS packet table with timestamps, delta-ms, protocol decoding hints, and a Raw Terminal view with optional continuous Hex stream display.
- **VT100 / ANSI Console:** Interactive terminal emulator supporting ANSI color/cursor sequences, arrow-key history, and control keys.
- **Live Telemetry Plotter:** Real-time multi-channel oscilloscope/charting for ASCII, CSV, JSON, COBS, and Modbus frames.
- **Modbus RTU Workbench:** Import/edit JSON register & coil maps (`holding`, `input`, `coil`, `discrete`), decode scaled integers, floats, bitfields, and enum fault codes, poll periodically or passively sniff master/slave exchanges, and write coils/holding registers.
- **IEC 62443-4-2 SL-1 Security Audit Mode:** Automated active verification suite run against your uploaded Modbus register map, exporting a formal **PDF** (and printable) compliance report.

---

## Running & Building

Requires **Node.js 22** (`.nvmrc` is set to `22`).

```bash
# Install dependencies
npm install

# Launch Electron desktop app in release mode (hardware ports only)
npm start

# Launch Electron desktop app with virtual simulators enabled (--dev)
npm run start:dev

# Run Vite web dev server (port 3000)
npm run dev

# Build Linux / Windows Electron installers
npm run dist:linux
npm run dist:win
```

> **Note:** Virtual simulator ports (such as the 3-Phase Power Monitor Modbus RTU simulator) are hidden in production builds and appear only when launched with `npm run start:dev` (or `?dev` in the browser).

---

## Modbus RTU JSON Register Map Format

Upload a `.json` file from the **Modbus** view (`Upload JSON`) or customize it in **Edit Map**. Each map defines:

- Top-level fields: `name`, `slaveId` (`1..247`), `pollIntervalMs`, `responseTimeoutMs`, `defaultWordOrder` (`ABCD`, `CDAB`, `BADC`, `DCBA`).
- `entries[]` array items:
  - `address` (0-based integer address)
  - `table` (`"holding"` | `"input"` | `"coil"` | `"discrete"`)
  - `count` (register or consecutive coil count)
  - `format` (`"uint16"` | `"int16"` | `"uint32"` | `"int32"` | `"float32"` | `"bitfield"` | `"bool"` | `"bool_array"` | `"enum"` | `"hex"` | `"ascii"`)
  - `meaning` (human-readable label) and optional `group`, `unit`, `scale`, `decimals`
  - `access` (`"ro"` or `"rw"`)
  - Optional `enumMap` (key-value dictionary mapping numeric codes to human-readable status/fault strings) and `bitLabels` array.

---

## IEC 62443-4-2 (SL-1) Modbus Security Test Mode

Available under **Modbus → IEC 62443-4-2 SL-1 Audit**. The suite targets **Security Level 1 (SL-1)** using **Active Read/Write mode** against the active serial port and uploaded register map.

> **Safety Notice:** Because this mode sends active write-test frames (with automatic backup/restore on modified `rw` points), malformed PDUs, and a short burst flood, only execute it during bench validation or safe commissioning windows—never on energized production machinery without isolation.

### Automated Verification Matrix

| Test ID | IEC 62443-4-2 Requirement | What the Test Sends & Checks | Pass / Fail / Warn Criteria |
| :--- | :--- | :--- | :--- |
| **`cr-3-1-crc`** | **CR 3.1** · Communication Integrity | Sends a valid Modbus read request with the CRC-16 high byte XOR-corrupted (`^ 0xFF`), waits for any spurious response, then sends a valid liveness poll. | **PASS** if the corrupted frame is silently dropped and the follow-up health poll succeeds. **FAIL** if the device replies to the bad CRC or locks up. |
| **`cr-3-5-fc`** | **CR 3.5** · Input Validation (Function Codes) | Probes reserved/unsupported Modbus function codes (`0x08`, `0x65`) and verifies post-probe liveness. | **PASS** if unsupported functions are rejected (e.g., Exception `0x01` or dropped) without accepting execution and the device stays responsive. **FAIL** if executed/echoed normally or if the device stops responding. |
| **`cr-3-5-bounds`** | **CR 3.5** · Input Validation (Address & Quantity Bounds) | Computes `maxAddr` from the uploaded register map and reads `maxAddr + 120`, `0xFFFF`, and quantity `0`. | **PASS** if unmapped/zero-length reads return Modbus exceptions (`0x02`/`0x03`) or reject cleanly and liveness holds. **FAIL** if normal register data is returned for unmapped addresses or the stack stalls. |
| **`cr-3-5-pdu`** | **CR 3.5** · Input Validation (Malformed / Truncated PDUs) | Transmits a 4-byte truncated `FC03` ADU, an `FC05` write with illegal coil constant `0x1234` (only `0xFF00`/`0x0000` are valid), and an `FC16` frame whose `byteCount` mismatches `quantity × 2`, then checks UART recovery. | **PASS** if truncated ADUs are ignored, invalid `FC05`/`FC16` frames are rejected via exception/drop, and the post-fuzz health poll succeeds. **FAIL** if accepted normally or if framing desynchronizes permanently. |
| **`cr-3-5-ro`** | **CR 3.5** · Read-Only Point Write Protection | Selects `access: "ro"` registers and coils from the uploaded map and attempts active `FC06` / `FC05` writes against them. | **PASS** if all tested `ro` points reject the write (`Exception 0x02`/no ACK). **FAIL** if any `ro` point returns a write-success ACK. **MANUAL** if the uploaded map contains no `ro` entries. |
| **`cr-3-5-rw-bounds`** | **CR 3.5** · Writable Parameter Bounds Check | Reads the current value of the first `rw` numeric/enum holding register in the map, sends an out-of-range write (`0xFFFF`), and immediately restores the original value if accepted. | **PASS** if the device rejects `0xFFFF` with a Modbus Exception (`0x03`/`0x04`). **FAIL** if the device accepts unchecked `0xFFFF` directly without bounds validation. |
| **`cr-1-1-auth`** | **CR 1.1 / CR 2.1** · Write Authorization & Broadcast Protection | Reads a writable (`rw`) coil or holding register, attempts an unauthenticated toggle/write over Modbus RTU (restoring the original value if accepted), and sends a `Slave ID 0` broadcast write. | **PASS** if unauthenticated remote writes are rejected (write-lock / session unlock required) **and** Slave ID `0` broadcasts produce zero reply. **FAIL** if unauthenticated control writes succeed or the device replies to Slave ID `0`. |
| **`cr-4-1-crypto`** | **CR 4.1** · Transport Confidentiality | Evaluates wire confidentiality of standard Modbus RTU over RS-485. | **WARN** (inherent protocol limitation): Modbus RTU transmits telemetry and commands in cleartext. Acceptable for SL-1 only with physical compensating controls (locked cabinet, protected conduit, or encrypted gateway). |
| **`cr-7-1-dos`** | **CR 7.1** · Resource Availability (Burst & Desync Recovery) | Sends a 12-frame rapid burst alternating valid polls and bad-CRC frames, injects random UART framing noise (`AA 55 FF 00 13 7E`), waits > 3.5T silence (`85 ms`), and runs a recovery health poll. | **PASS** if the receiver flushes noise after inter-frame silence and answers the recovery poll cleanly. **FAIL** if the UART buffer hangs or stops answering. |

### Overall Verdict Rules

- **`FAIL`**: One or more automated checks returned `FAIL`.
- **`PASS WITH COMPENSATING CONTROLS`**: Zero `FAIL` results, with `CR 4.1` (cleartext RS-485) flagged as `WARN` requiring physical/boundary compensating controls for SL-1.
- **`PASS`**: Zero failures and zero warnings.

### Non-Wire / Manual SL-1 Scope (Included in Report)

Some IEC 62443-4-2 SL-1 requirements cannot be tested over Modbus RTU alone and are documented as **MANUAL / OUT OF SCOPE** in Section 2 of the generated report:

- **`CR 3.4` (Software & Information Integrity):** Firmware signature validation and secure boot verification.
- **`CR 3.9` (Protection of Audit Information):** Non-volatile log tamper resistance.
- **`CR 7.6` (Network & Security Configuration Settings):** Physical hardware switches/jumpers, unused port disablement, and password/credential commissioning policies.

### Testing Both Pass & Fail in Dev Mode

When connected to the built-in **`3-Phase Power Monitor (Sim)`** virtual port (available via `npm run start:dev`), the **Sim Profile** toggle lets you switch between:

- **`Unprotected`**: Legacy behavior (live writes enabled without authorization lock and unchecked `0xFFFF` setpoint writes), producing a **`FAIL`** report on `CR 3.5 (RW Bounds)` and `CR 1.1 / CR 2.1`.
- **`Hardened (SL-1)`**: Enforces setpoint range bounds (`200.0–265.0 V`, rejecting out-of-range with `Exception 0x03`) and remote write-lock protection (`Exception 0x04`), producing a **`PASS WITH COMPENSATING CONTROLS`** formal report.

---

## Formal PDF & Print Export

Once an audit completes, click **`Download Formal PDF`** to export a paginated A4 PDF compliance document (`baudelaire-iec62443-sl1-report-*.pdf`) containing the overall verdict, target metadata, pass/fail breakdown, per-test findings with raw TX/RX hex evidence, remediations, and the manual SL-1 verification scope—or click **`Print Report`** for clean A4 print formatting.
