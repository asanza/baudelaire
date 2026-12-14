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

Available under **Modbus → IEC 62443-4-2 SL-1 Audit**. The suite targets **Security Level 1 (SL-1)** using **Active Read/Write mode** against the active serial port, baud-rate framing, and uploaded register map (~1,550+ frames across 15 checks).

Before running, Baudelaire computes a baud-rate-aware runtime estimate (highlighting an advance notice whenever the upper-bound runtime exceeds **60 seconds**, e.g., at low baud rates or when a target silently drops unsupported probes). High-rate fuzz, saturation, and endurance phases mute terminal table DOM churn so the UI remains responsive and **`Abort Audit`** cancels immediately.

> **Safety Notice:** Because this mode sends active write-test frames (with automatic backup/restore on modified `rw` points), valid-CRC grammar probes, turnaround collisions, a 500-frame zero-gap saturation burst, and 600 endurance cycles, only execute it during bench validation or safe commissioning windows—never on energized production machinery without isolation.

### Automated Verification Matrix (15 Checks)

| Test ID | IEC 62443-4-2 Requirement | What the Test Sends & Checks | Pass / Fail / Warn Criteria |
| :--- | :--- | :--- | :--- |
| **`cr-3-1-crc`** | **CR 3.1** · Communication Integrity | Sends 6 CRC-16 corruption vectors (`CRC_HI^0xFF`, `CRC_LO^0xFF`, swapped CRC bytes, payload bit-flip, `0x0000`, `0xFFFF`), then polls device liveness. | **PASS** if all 6 corrupted frames are silently dropped and the follow-up health poll succeeds. **FAIL** if any bad CRC receives a reply or stalls the target. |
| **`cr-3-5-fc`** | **CR 3.5 / CR 7.7** · Full Function Code Sweep (`0x07–0x7F`) | Sweeps all 119 non-data-model Modbus function codes (diagnostics, file record, MEI, vendor/reserved ranges `0x07..0x7F`), then checks liveness. | **PASS** if every non-whitelisted function code returns an exception or is silently dropped and liveness holds. **FAIL** if an unsupported FC executes normally or locks up the target. |
| **`cr-3-5-bounds`** | **CR 3.5** · Address & Quantity Boundary Matrix | Dynamically computes `maxAddr` from the uploaded map and probes `maxAddr + 1`, `maxAddr + 120`, `0x7FFF`, `0xFFFF`, `qty = 0`, `qty = 126`, `qty = 2001`, `qty = 0xFFFF`, and 16-bit wrap-around (`0xFFFE` qty `4`). | **PASS** if every invalid address/quantity returns a Modbus exception (`0x02`/`0x03`) or drops cleanly and liveness holds. **FAIL** if unmapped/overflow reads succeed or stall. |
| **`cr-3-5-pdu`** | **CR 3.5** · Malformed, Truncated & Oversized ADUs | Sends 1–4 byte truncated ADUs, 4 illegal `FC05` coil operands (`0x0001`, `0x1234`, `0xFF01`, `0xFFFF`), mismatched `FC0F`/`FC10` byte-counts, and an oversized **259-byte `FC10` ADU** exceeding the 256-byte RTU cap. | **PASS** if truncated ADUs are ignored, all malformed/oversized frames are rejected, and post-fuzz liveness succeeds. **FAIL** if accepted normally or if the parser fails recovery. |
| **`cr-3-5-grammar`** | **CR 3.5** · Valid-CRC Grammar PDU Fuzzer | Targets deep firmware switch-cases using **valid CRC-16 frames**: all 21 `FC08` subfunctions (`0x00–0x14`), `FC2B/MEI` object IDs, `FC14/15/16/17` sub-parser length skews, off-by-one `FC0F/FC10` `byteCount` payloads, and `FC01..04` quantity boundaries (~58 probes). | **PASS** if deep sub-parsers handle all valid-CRC vectors safely without accepting off-by-one skews or stalling. **FAIL** if malformed sub-headers are accepted or crash the stack. |
| **`cr-3-5-interframe`** | **CR 3.5 / CR 7.1** · Baud-Aware Inter-Frame Timing (`T3.5`) | Computes `T3.5` from live UART baud/framing (`1.75 ms` above 19.2k bps) and tests 6 back-to-back `< 3.5T` concatenated frame collisions (`0 ms` gap) plus 4 split-frame halves separated by `> 3.5T` idle silence. | **PASS** if stale half-frames are discarded after `> 3.5T` silence (no stitched false ACKs) and collisions do not corrupt or stall the receiver. **FAIL** if half-frames stitch or framing corrupts. |
| **`cr-3-5-ro`** | **CR 3.5** · Read-Only Point Write Protection | Sends active `FC06` / `FC05` write attempts to **every** `access: "ro"` register and coil defined in the uploaded register map. | **PASS** if all tested `ro` points reject unauthorized writes. **FAIL** if any `ro` point returns a write-success ACK. **MANUAL** if the map has zero `ro` entries. |
| **`cr-3-5-rw-bounds`** | **CR 3.5** · Writable Parameter Boundary Sweep | Reads each writable (`rw`) numeric/enum holding register (up to 8), probes out-of-range `0xFFFF`, and automatically restores the original value if accepted. | **PASS** if all writable parameters reject extreme out-of-range writes with a Modbus exception (`0x03`/`0x04`). **FAIL** if unchecked `0xFFFF` writes are accepted. |
| **`cr-1-1-auth`** | **CR 1.1 / CR 2.1** · Write Authorization & Broadcast Protection | Reads a writable (`rw`) coil/register, attempts an unauthenticated toggle/write (restoring the original value if accepted), and sends `Slave ID 0` broadcast `FC05`/`FC06` frames. | **PASS** if unauthenticated writes are rejected (write-lock / unlock required) **and** Slave ID `0` broadcasts produce zero reply. **FAIL** if unauthenticated control writes succeed or Slave ID `0` replies. |
| **`cr-5-1-isolation`** | **CR 5.1** · Slave ID Isolation | Polls 3 adjacent/unassigned Modbus Slave IDs while targeting Slave `N`. | **PASS** if all non-matching Slave IDs are ignored silently. **FAIL** if the device answers for an unassigned Slave ID. |
| **`cr-3-5-fuzz`** | **CR 3.5** · Deterministic Protocol Mutation Fuzzer | Transmits 120 deterministically seeded pseudo-random ADU mutations (lengths 4–42B, random FCs, valid/corrupt CRCs, avoiding unintended valid write mutations) with intermediate liveness checkpoints every 30 frames. | **PASS** if all 4 intermediate checkpoints and the final liveness check pass cleanly. **FAIL** if the target hangs or drops checkpoints. |
| **`cr-7-1-turnaround`** | **CR 7.1** · Half-Duplex Turnaround Collision Stress | Issues 16 valid `FC03` read polls and fires a colliding frame `4–14 ms` later inside the slave TX / RS-485 DE turnaround window, then verifies recovery. | **PASS** if the RS-485 driver and UART state machine recover cleanly after all 16 collisions. **FAIL** if turnaround collisions lock up the receiver. |
| **`cr-4-1-crypto`** | **CR 4.1** · Transport Confidentiality | Evaluates wire confidentiality of standard Modbus RTU over RS-485. | **WARN** (inherent protocol limitation): Modbus RTU transmits in cleartext; acceptable for SL-1 only with physical compensating controls (locked cabinet, protected conduit, or encrypted gateway). |
| **`cr-7-1-saturation`** | **CR 7.1** · 100% Wire-Saturation DMA Burst | Sends **500 back-to-back zero-gap frames** packed into 20 single-write OS chunks (`25` frames/chunk) to saturate UART FIFO/DMA buffers, followed by `> 3.5T` silence and 3 recovery polls. | **PASS** if UART RX/DMA buffers recover and **3/3** post-saturation health polls pass. **FAIL** if any recovery poll fails. |
| **`cr-7-1-endurance`** | **CR 7.1 / CR 7.2** · Endurance & Latency-Drift Stress | Executes **600 discrete parsed transactions** (valid reads, `0xFFFF` OOBs, illegal `FC66`) across 10 checkpoints, comparing baseline vs. tail response latency. | **PASS** if **10/10** checkpoints pass with no severe latency creep. **FAIL** if any checkpoint fails or latency degrades (`> 5x + 45 ms`), indicating heap/buffer leaks. |

> **Hardware Fault Injection:** For microsecond-exact `1.5T` intra-frame pauses, hardware parity/framing bit glitches, `BREAK` assertions, and physical `A/B` short-circuit injection beyond USB-UART timing limits, see the companion MCU stress board architecture in [`HARDWARE_STRESS_BOARD.md`](./HARDWARE_STRESS_BOARD.md).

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

---

## License, Privacy & Microsoft Store Packaging

- **License:** Baudelaire is open-source software licensed under the [Apache License 2.0](./LICENSE).
- **Privacy Policy:** Baudelaire runs locally on your workstation and communicates only with the serial/USB-UART hardware ports or virtual simulators you explicitly open. It does not collect telemetry, analytics, crash dumps, or user data, and does not transmit data to external servers.
- **Windows MSIX Packaging:** The GitHub Actions Windows pipeline also produces an `.msix` package via `electron/build-msix.ps1` for Microsoft Store submission. To bind it to your Microsoft Partner Center listing, set `MS_STORE_IDENTITY_NAME`, `MS_STORE_PUBLISHER`, and `MS_STORE_PUBLISHER_DISPLAY_NAME` under **Settings → Secrets and variables → Actions → Variables**.
