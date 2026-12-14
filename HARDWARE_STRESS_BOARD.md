# Baudelaire Companion MCU Hardware Stress Board (`BFI-1`)

> **Zephyr Firmware Available:** See [`firmware/README.md`](./firmware/README.md) for the complete Zephyr RTOS implementation targeting the WeAct BlackPill `STM32F411CEU6` (`blackpill_f411ce`).

A standard PC USB-to-RS485 adapter cannot synthesize microsecond-exact `1.5T` intra-frame pauses, parity/framing errors, `BREAK` assertions, or sub-millisecond mid-reply bus collisions because OS USB bulk transfers batch bytes in `1–16 ms` intervals.

This document specifies a compact, low-cost **Companion Microcontroller Stress Board (`BFI-1`)** controlled by Baudelaire over a USB CDC serial command channel (`BFI/1.0` JSON lines) to perform deterministic physical-layer and real-time UART stress testing on RS-485 Modbus RTU targets.

---

## 1. Recommended Hardware Architecture

```text
  +--------------------+    USB CDC (115200/921600)    +-------------------------------+
  |   Baudelaire App   | <===========================> |  MCU (STM32G431 or RP2040)    |
  | (JSON Control Link)|                               |  - Hardware microsecond timer |
  +--------------------+                               |  - UART1 TX/RX + DE GPIO      |
                                                       |  - EXTI RX start-bit capture  |
                                                       +---------------+---------------+
                                                                       |
                                 +-------------------------------------+-------------------------------------+
                                 |                                                                           |
                                 v                                                                           v
                    +-------------------------+                                               +-----------------------------+
                    | Isolated RS-485 Driver  |                                               | Optional Fault Relay / MUX  |
                    | (ISO3082 / ADM2587E)    |                                               | - A/B Short MOSFET          |
                    | + Hardware TX Kill/DE   |                                               | - Fail-Safe Bias Disconnect |
                    +------------+------------+                                               +--------------+--------------+
                                 |                                                                           |
                                 +----------------------------- RS-485 A / B / GND --------------------------+
                                                                       |
                                                                       v
                                                       +-------------------------------+
                                                       |  Target Modbus RTU Slave DUT  |
                                                       +-------------------------------+
```

### Target MCU Choice
- **Option A — STM32G431 / STM32F411 ("Black Pill" or custom 2-layer PCB):** Native hardware Modbus RTU receiver timeout (`RTO` / `CHAR` match), 16/32-bit microsecond timers (`TIM2`), DMA UART TX/RX, and sub-2µs `EXTI` edge interrupts on `UART_RX`.
- **Option B — RP2040 (Raspberry Pi Pico):** **PIO state machines** can bit-bang arbitrary stop-bit glitches, exact `1.5T` intra-character stalls, parity flips, and sub-microsecond turnaround collisions completely independently of CPU load.

### Transceiver & Protection Stage
- **Isolated RS-485 Transceiver:** `ISO3082` or `ADM2587E` (protects host PC/laptop during intentional bus collisions and A/B short faults).
- **Optional Physical Fault Stage:** Dual N-MOSFET or `TMUX1574` analog switch across `A-B` and `GND` (controlled by `GPIO_SHORT_AB`, `GPIO_BREAK`) to simulate wiring faults while protecting the isolated driver via `10 Ω` PTC current-limiting resistors.

---

## 2. Capabilities Enabled Beyond Host USB-Serial

| Hardware Stress Mode | Why a PC Adapter Fails | How the `BFI-1` MCU Executes It |
| :--- | :--- | :--- |
| **`intra_frame_gap_1_5t`** | USB driver flushes chunks unpredictably (`1–16 ms`). | Sends byte `0..3` of a valid ADU, stalls hardware timer for exact `T1.5 + Δµs` (`e.g. 1.6 ms` @ 9600 bps), then sends byte `4..7`. Tests strict 1.5T/3.5T idle timer handling. |
| **`turnaround_collide`** | PC cannot detect slave's first reply bit in `< 5 ms`. | Arm `EXTI` on `RS485_RX` falling edge after sending `FC03`; wait `delay_us` (`50..2000 µs`), assert `DE=1` mid-slave-reply, and blast collision bytes. |
| **`uart_bit_faults`** | OS serial drivers drop/normalize bad parity/framing. | Reconfigures UART parity bit (`EVEN`/`ODD`/`MARK`/`SPACE` per byte) or forces `0.5` stop-bit truncation / `BREAK` low (`500..20000 µs`) mid-frame. |
| **`line_saturation_burst`** | Host OS timer loop caps at ~250 frames/s. | Streams `10,000–100,000` frames at exact `T3.5` wire cadence directly from MCU SRAM/DMA, logging hardware `txCount`, `rxValid`, `rxExc`, `rxTimeout`, and `min/max/p95` turnaround in microseconds. |
| **`bus_short_recovery`** | Not possible on USB adapter. | Asserts `GPIO_SHORT_AB` for `250 ms` during active polling, releases, and verifies slave RS-485 recovery + fail-safe state. |

---

## 3. Proposed Control Protocol (`BFI/1.0` over USB CDC)

Baudelaire speaks **newline-delimited JSON (`115200 8N1`)** to the MCU control port while keeping the target RS-485 port under `BFI-1` firmware real-time control:

### Handshake
Host sends:
```json
{"bfi":"1.0","cmd":"hello"}
```
Board replies:
```json
{"bfi":"1.0","ok":true,"board":"BFI-1-STM32G4","fw":"1.0.0","features":["1.5t_gap","collide_us","parity_err","break_us","dma_flood"]}
```

### Execute Microsecond Turnaround Collision
```json
{"cmd":"run","mode":"turnaround_collide","baud":115200,"slave":1,"req_hex":"010300000001840A","collide_hex":"01030000FFFF","delay_us":250,"cycles":100}
```
Board response stream:
```json
{"event":"progress","done":50,"total":100}
{"event":"result","ok":true,"cycles":100,"post_health_ok":true,"min_turnaround_us":412,"max_turnaround_us":680}
```

### Execute `1.5T` Intra-Frame Gap Sweep
```json
{"cmd":"run","mode":"intra_frame_gap","baud":9600,"req_hex":"010300000001840A","split_at":4,"gap_us_list":[1200,1600,2000,3600,4500]}
```

### Abort Active Hardware Run
```json
{"cmd":"abort"}
```
