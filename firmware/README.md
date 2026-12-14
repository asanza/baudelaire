# Baudelaire BFI-1 Companion Firmware (Zephyr RTOS · BlackPill STM32F411CEU6)

Deterministic microsecond RS-485 Modbus RTU stress testing, timing characterization, and fault-injection firmware for the **WeAct BlackPill `STM32F411CEU6`**, controlled by **Baudelaire** over USB-C CDC ACM (`BFI/1.0` NDJSON).

---

## 1. What You Need

### Hardware
1. **WeAct BlackPill `STM32F411CEU6`** (`blackpill_f411ce`, 25 MHz HSE crystal, USB-C port)
2. **External RS-485 Transceiver** with manual `DE` / `/RE` control:
   - **Recommended (Isolated / 3.3 V native):** `ISO3082`, `ADM2587E`, or `MAX3485` powered from `3V3`.
   - **Standard 5 V module:** `MAX485` (`PA2` and `PA3` on STM32F411CEU6 are 5V-tolerant `FT` digital pins; bridge `DE` and `/RE` together to `PA1`).
3. **120 Ω Termination Resistor** across `A` and `B` (if testing a single DUT on a short bench cable) and a **common `GND`** reference between transceiver and DUT.
4. *(Optional)* An N-MOSFET across `A` and `B` (with `10 Ω` current-limiting resistors) driven by `PB0` for automated `bus_short` recovery testing.

### Wiring Table (`BlackPill` ↔ `RS-485 Transceiver`)

| BlackPill Pin | Function | RS-485 Module Pin | Notes |
| :--- | :--- | :--- | :--- |
| **`USB-C` (`PA11`/`PA12`)** | USB OTG FS CDC ACM | Host PC | Connects directly to Baudelaire (`BFI/1.0`) |
| **`PA2`** | `USART2_TX` | `DI` (TXD) | 5V-tolerant `FT` digital pin |
| **`PA3`** | `USART2_RX` | `RO` (RXD) | Also polled directly at ~20 ns resolution for RX start bit |
| **`PA1`** | `DE` / `/RE` GPIO | `DE` + `/RE` | Active-High TX, automatically dropped on `USART2_SR_TC` |
| **`PB0`** *(optional)* | Bus Short Fault | Fault MOSFET Gate | Used only by `bus_short` mode |
| **`PC13`** | On-board LED (`led0`) | — | Slow heartbeat idle, solid ON while executing a test |
| **`PA0`** | On-board `KEY` (`sw0`) | — | Hardware emergency abort button |
| **`3V3` / `5V` & `GND`** | Power | `VCC` & `GND` | Match your transceiver IC (`3V3` for MAX3485/ISO3082, `5V` for MAX485) |

---

## 2. Software Prerequisites

1. **Zephyr RTOS Workspace & ARM SDK** (Zephyr 3.7+ / 4.x):
   ```bash
   # One-time Zephyr workspace setup (if you do not already have ~/zephyrproject)
   pip install west
   west init ~/zephyrproject
   cd ~/zephyrproject
   west update
   west zephyr-export
   pip install -r ~/zephyrproject/zephyr/scripts/requirements.txt
   ```
   Install the **Zephyr SDK** (`arm-zephyr-eabi` toolchain) per the official Zephyr Getting Started guide.
2. **USB DFU Flashing Tool (`dfu-util`)**:
   - **Linux:** `sudo apt install dfu-util`
   - **macOS:** `brew install dfu-util`
   - **Windows:** Install `dfu-util` (`winget install dfu-util` or Scoop/MSYS2). When the BlackPill is in DFU mode, use [Zadig](https://zadig.akeo.ie/) once to bind **`STM32 BOOTLOADER`** (`0483:DF11`) to the **WinUSB** driver.

---

## 3. Build & Flash via USB DFU (`BOOT0`)

Run from your Zephyr environment (with `ZEPHYR_BASE` exported or inside your `west` workspace):

```bash
# Build for WeAct BlackPill STM32F411CEU6
west build -p always -b blackpill_f411ce /path/to/baudelaire/firmware
```

Put the BlackPill into its built-in **USB ROM DFU bootloader** (no ST-Link needed):
1. Hold down the **`BOOT0`** button on the BlackPill.
2. Press and release **`NRST`** (Reset).
3. Release **`BOOT0`**.

Flash the compiled image:
```bash
west flash
# Or invoke dfu-util directly:
dfu-util -d 0483:df11 -a 0 -s 0x08000000:leave -D build/zephyr/zephyr.bin
```

After resetting, the BlackPill enumerates on your PC as **`Baudelaire BFI-1 RS485 Probe`** (`/dev/ttyACM*` on Linux, `/dev/cu.usbmodem*` on macOS, or `COMx` on Windows). Open **Baudelaire → Modbus → Hardware Bench (BFI-1)** and click **Detect BFI-1 Probe**.

---

## 4. Supported `BFI/1.0` Commands

All commands and responses are newline-delimited JSON (`NDJSON`) over USB CDC ACM:

- `{"bfi":"1.0","cmd":"hello"}` — Identify probe, MCU UID, firmware version, and capabilities.
- `{"cmd":"pin_check"}` — Verify `PA3` RX idle state and `PA1` `DE/RE` toggle health.
- `{"cmd":"abort"}` — Immediately halt the active test and release `DE=0`.
- `{"cmd":"run","mode":"timing_profile",...}` — Microsecond `DE-drop -> RX-start-bit` turnaround profiler (`min/avg/p50/p95/max/jitter_us`).
- `{"cmd":"run","mode":"intra_frame_gap",...}` — Sub-millisecond `1.5T`/`3.5T` intra-character pause sweep (`gap_us_list`).
- `{"cmd":"run","mode":"turnaround_collide",...}` — Catches DUT RX start bit at ~20 ns resolution, delays `delay_us`, and asserts `DE=1` mid-reply.
- `{"cmd":"run","mode":"uart_bit_faults",...}` — Hardware `BREAK` pulse (`break_us`), inverted parity bit, 2-byte runt frame, and CRC flip + recovery check.
- `{"cmd":"run","mode":"line_saturation",...}` — Back-to-back mixed valid/corrupt/illegal-FC/noise frames with configurable `inter_frame_us`.
- `{"cmd":"run","mode":"fuzz_sweep",...}` — Seeded SRAM protocol mutation fuzzer (`4–264 B` frames) with periodic health checkpoints.
- `{"cmd":"run","mode":"bus_short",...}` — Optional `PB0` A/B short recovery test (`short_ms`).
