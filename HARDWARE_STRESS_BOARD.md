# Baudelaire Companion MCU Hardware Stress Board (`BFI-1`)

> **Zephyr Firmware Available:** See [`firmware/README.md`](./firmware/README.md) for the complete Zephyr RTOS implementation targeting the **Raspberry Pi Pico 2 W (`rpi_pico2/rp2350a/m33/w`)** in USB-only mode.

A standard PC USB-to-RS485 adapter cannot synthesize microsecond-exact `1.5T` intra-frame pauses, parity/framing errors, `BREAK` assertions, or sub-millisecond mid-reply bus collisions because OS USB bulk transfers batch bytes in `1–16 ms` intervals.

This document specifies the **Raspberry Pi Pico 2 W (`BFI-1`)** companion microcontroller probe controlled by Baudelaire over native USB CDC ACM (`BFI/1.0` NDJSON) to perform deterministic physical-layer and real-time UART stress testing on RS-485 Modbus RTU targets.

---

## 1. Hardware Architecture

```text
  +--------------------+      Native USB CDC ACM       +-------------------------------+
  |   Baudelaire App   | <===========================> | Raspberry Pi Pico 2 W         |
  | (NDJSON BFI/1.0)   |                               | (RP2350A Cortex-M33 @ 150MHz) |
  +--------------------+                               | - Cortex-M33 DWT cycle timer  |
                                                       | - PL011 UART0 (GP0/GP1) + GP2 |
                                                       | - Single-cycle SIO edge poll  |
                                                       +---------------+---------------+
                                                                       |
                                 +-------------------------------------+-------------------------------------+
                                 |                                                                           |
                                 v                                                                           v
                    +-------------------------+                                               +-----------------------------+
                    | 3.3 V RS-485 Driver     |                                               | Optional Fault Relay / MUX  |
                    | (MAX3485 / ISO3082)     |                                               | - A/B Short MOSFET (GP3)    |
                    | + DE//RE Control (GP2)  |                                               | - Fail-Safe Bias Disconnect |
                    +------------+------------+                                               +--------------+--------------+
                                 |                                                                           |
                                 +----------------------------- RS-485 A / B / GND --------------------------+
                                                                       |
                                                                       v
                                                       +-------------------------------+
                                                       |  Target Modbus RTU Slave DUT  |
                                                       +-------------------------------+
```

### Microcontroller Highlights (`RP2350A` Cortex-M33)
- **ARM Cortex-M33 @ 150 MHz:** Sub-microsecond `DWT->CYCCNT` cycle counter (`~6.7 ns` resolution) plus single-cycle `SIO->GPIO_IN` pin sampling on `GP1` (`UART0_RX`).
- **ARM PL011 `UART0`:** Direct `UARTFR.BUSY` polling guarantees `DE` drops only after the final stop bit leaves the shift register, and `UARTLCR_H.BRK` produces glitch-free microsecond UART `BREAK` pulses.
- **Drag-and-Drop UF2 Flashing:** Holding `BOOTSEL` mounts the Pico 2 W as an `RP2350` mass-storage drive for flashing `zephyr.uf2` without external debuggers or drivers.
- **Future Wireless Ready:** Built in USB-only mode (`CYW43439` disabled) with zero transport rework needed to expose TCP/BLE control later.

### Transceiver & Protection Stage (**3.3 V Only**)
- **3.3 V RS-485 Transceiver:** `MAX3485`, `SP3485`, or isolated `ISO3082` powered from Pico 2 W `3V3(OUT)`. RP2350 GPIOs are **NOT 5 V-tolerant**.
- **Optional Physical Fault Stage:** N-MOSFET across `A` and `B` driven by `GP3` with `10 Ω` current-limiting resistors for automated `bus_short` recovery testing.

---

## 2. Capabilities Enabled Beyond Host USB-Serial

| Hardware Stress Mode | Why a PC Adapter Fails | How the Pico 2 W `BFI-1` Executes It |
| :--- | :--- | :--- |
| **`intra_frame_gap`** | USB driver flushes chunks unpredictably (`1–16 ms`). | Sends byte `0..3` of a valid ADU, stalls DWT cycle timer for exact `T1.5 + Δµs`, then clocks out byte `4..7`. |
| **`turnaround_collide`** | PC cannot detect slave's first reply bit in `< 5 ms`. | Samples `GP1` falling edge via single-cycle SIO after `UARTFR.BUSY` clears, waits `delay_us`, asserts `GP2` (`DE=1`), and collides mid-reply. |
| **`uart_bit_faults`** | OS serial drivers drop/normalize bad parity/framing. | Asserts `UARTLCR_H.BRK` for exact `break_us`, transmits inverted parity frames, 2-byte runts, and bit-flipped CRCs, then probes recovery. |
| **`line_saturation`** | Host OS timer loop caps at ~250 frames/s. | Streams up to `100,000` mixed valid, bad-CRC, illegal-FC, and noise frames continuously from RP2350 SRAM. |
| **`bus_short`** | Not possible on USB adapter. | Asserts `GP3` MOSFET for `short_ms`, releases, and verifies slave RS-485 recovery. |

---

## 3. Control Protocol (`BFI/1.0` over USB CDC ACM)

Baudelaire communicates over newline-delimited JSON (`NDJSON`) on the Pico 2 W's native USB CDC ACM port:

### Handshake
Host sends:
```json
{"bfi":"1.0","cmd":"hello"}
```
Board replies:
```json
{"bfi":"1.0","ok":true,"board":"BFI-1-Pico2W-RP2350","fw":"1.0.0","mcu":"RP2350A Cortex-M33","uid":"...","features":["timing_profile","1.5t_gap","collide_us","uart_bit_faults","line_saturation","fuzz_sweep","bus_short","batch_replay","pin_check"]}
```
