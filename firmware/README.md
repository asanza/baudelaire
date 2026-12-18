# Baudelaire BFI-1 Companion Firmware (Zephyr RTOS · Raspberry Pi Pico 2 W)

Deterministic microsecond RS-485 Modbus RTU stress testing, timing characterization, and fault-injection firmware for the **Raspberry Pi Pico 2 W (`RP2350A` ARM Cortex-M33)**, controlled by **Baudelaire** over native USB CDC ACM (`BFI/1.0` NDJSON).

> **USB-Only Mode:** Wireless drivers (`CYW43439` Wi-Fi / BLE) are intentionally disabled in `prj.conf` right now so the board runs cleanly over USB with zero wireless firmware blobs required. Status telemetry and `abort` commands operate directly over USB.

---

## 1. What You Need

### Hardware
1. **Raspberry Pi Pico 2 W** (`rpi_pico2/rp2350a/m33/w`, `RP2350A` @ 150 MHz, native USB)
2. **External 3.3 V RS-485 Transceiver** with manual `DE` / `/RE` control:
   - **Recommended:** `MAX3485`, `SP3485`, or isolated `ISO3082` / `ADM2587E` powered from **`3V3(OUT)`**.
   - **Electrical Safety Warning:** RP2350 GPIOs are strictly **3.3 V only** (NOT 5 V-tolerant). Do **not** wire an unbuffered 5 V `MAX485` `RO` pin directly to `GP1`.
3. **120 Ω Termination Resistor** across `A` and `B` (if testing a single DUT on a short bench cable) and a **common `GND`** reference between transceiver and DUT.
4. *(Optional)* An N-MOSFET across `A` and `B` (with `10 Ω` current-limiting resistors) driven by `GP3` for automated `bus_short` recovery testing.

### Wiring Table (`Pico 2 W` ↔ `3.3 V RS-485 Transceiver`)

| Pico 2 W Pin | Physical Pin | Function | RS-485 Module Pin | Notes |
| :--- | :--- | :--- | :--- | :--- |
| **`USB`** | Micro-USB | RP2350 USB CDC ACM | Host PC | Connects directly to Baudelaire (`BFI/1.0`) |
| **`GP0`** | Pin 1 | `UART0_TX` | `DI` (TXD) | 3.3 V CMOS output |
| **`GP1`** | Pin 2 | `UART0_RX` | `RO` (RXD) | **3.3 V max** · Sampled via single-cycle SIO (~6.7 ns at 150 MHz) |
| **`GP2`** | Pin 4 | `DE` / `/RE` GPIO | `DE` + `/RE` | Active-High TX, released when PL011 `BUSY` clears |
| **`GP3`** *(optional)* | Pin 5 | Bus Short Fault | Fault MOSFET Gate | Used only by `bus_short` mode |
| **`3V3(OUT)` & `GND`** | Pin 36 / 38 | Power | `VCC` & `GND` | Use native 3.3 V transceiver (`MAX3485` / `ISO3082`) |

---

## 2. Software Prerequisites

1. **Zephyr RTOS Workspace & ARM SDK** (Zephyr 4.x with `rp2350` / `rpi_pico2` support):
   ```bash
   pip install west
   west init ~/zephyrproject
   cd ~/zephyrproject
   west update
   west zephyr-export
   pip install -r ~/zephyrproject/zephyr/scripts/requirements.txt
   ```
   Install the **Zephyr SDK** (`arm-zephyr-eabi` toolchain) per the official Zephyr Getting Started guide. Note that **no Infineon Wi-Fi blobs** are needed for USB-only builds.

---

## 3. Build & Flash via `BOOTSEL` (`.uf2`)

Run from your Zephyr environment (with `ZEPHYR_BASE` exported or inside your `west` workspace):

```bash
# Build for Raspberry Pi Pico 2 W (ARM Cortex-M33, USB-only)
west build -p always -b rpi_pico2/rp2350a/m33/w /path/to/baudelaire/firmware
```

Put the Pico 2 W into its built-in **RP2350 UF2 bootloader** (no debugger or drivers required):
1. Unplug USB, hold down the white **`BOOTSEL`** button on the Pico 2 W, and plug the USB cable into your PC.
2. Release **`BOOTSEL`** — the board mounts as a USB drive named **`RP2350`**.
3. Copy `build/zephyr/zephyr.uf2` onto the **`RP2350`** drive (or run `west flash` / `picotool load build/zephyr/zephyr.uf2`).

After rebooting automatically, the Pico 2 W enumerates on your PC as **`Baudelaire BFI-1 RS485 Probe (Pico 2 W)`** (`/dev/ttyACM*` on Linux, `/dev/cu.usbmodem*` on macOS, or `COMx` on Windows). Open **Baudelaire → Hardware Bench (BFI-1)** and click **Detect BFI-1 Probe**.

---

## 4. Supported `BFI/1.0` Commands

All commands and responses are newline-delimited JSON (`NDJSON`) over USB CDC ACM:

- `{"bfi":"1.0","cmd":"hello"}` — Identify probe, RP2350 chip UID, firmware version, and capabilities.
- `{"cmd":"pin_check"}` — Verify `GP1` RX idle state, `GP2` `DE/RE` toggle health, and `150 MHz` DWT clock.
- `{"cmd":"abort"}` — Immediately halt the active test and release `DE=0`.
- `{"cmd":"run","mode":"timing_profile",...}` — Microsecond `DE-drop -> RX-start-bit` turnaround profiler (`min/avg/p50/p95/max/jitter_us`).
- `{"cmd":"run","mode":"intra_frame_gap",...}` — Sub-millisecond `1.5T`/`3.5T` intra-character pause sweep (`gap_us_list`).
- `{"cmd":"run","mode":"turnaround_collide",...}` — Catches DUT RX start bit via RP2350 SIO, delays `delay_us`, and asserts `DE=1` mid-reply.
- `{"cmd":"run","mode":"uart_bit_faults",...}` — Hardware PL011 `BREAK` pulse (`break_us`), inverted parity bit, 2-byte runt frame, and CRC flip + recovery check.
- `{"cmd":"run","mode":"line_saturation",...}` — Back-to-back mixed valid/corrupt/illegal-FC/noise frames with configurable `inter_frame_us`.
- `{"cmd":"run","mode":"fuzz_sweep",...}` — Seeded SRAM protocol mutation fuzzer (`4–264 B` frames) with periodic health checkpoints.
- `{"cmd":"run","mode":"batch_replay",...}` — Streams host-generated 64-frame grammar batches and returns per-frame reply outcomes.
- `{"cmd":"run","mode":"bus_short",...}` — Optional `GP3` A/B short recovery test (`short_ms`).
