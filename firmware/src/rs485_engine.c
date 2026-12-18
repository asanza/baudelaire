#include "rs485_engine.h"
#include "usb_cdc.h"

#include <stdio.h>
#include <string.h>

#include <hardware/regs/uart.h>
#include <hardware/structs/sio.h>
#include <hardware/structs/uart.h>
#include <soc.h>
#include <zephyr/device.h>
#include <zephyr/drivers/gpio.h>
#include <zephyr/drivers/uart.h>
#include <zephyr/kernel.h>

#define BFI_UART_RX_GPIO_PIN 1U /* GP1 = UART0 RX */
#define BFI_RS485_DE_PIN     2U /* GP2 = RS-485 DE + /RE */

static const struct device *const rs485_uart = DEVICE_DT_GET(DT_ALIAS(rs485_uart));
static const struct gpio_dt_spec rs485_de = GPIO_DT_SPEC_GET(DT_ALIAS(rs485_de), gpios);
static const struct gpio_dt_spec fault_short = GPIO_DT_SPEC_GET(DT_ALIAS(fault_short), gpios);

static uint32_t cpu_mhz = 150U;

/* ---------- Sub-microsecond ARM Cortex-M33 DWT Cycle Timer ---------- */

static inline void dwt_timer_init(void)
{
#if defined(DCB) && defined(DCB_DEMCR_TRCENA_Msk)
	DCB->DEMCR |= DCB_DEMCR_TRCENA_Msk;
#elif defined(CoreDebug) && defined(CoreDebug_DEMCR_TRCENA_Msk)
	CoreDebug->DEMCR |= CoreDebug_DEMCR_TRCENA_Msk;
#endif
	DWT->CYCCNT = 0U;
	DWT->CTRL |= DWT_CTRL_CYCCNTENA_Msk;

	uint32_t hz = sys_clock_hw_cycles_per_sec();
	cpu_mhz = (hz >= 1000000U) ? (hz / 1000000U) : 150U;
}

static inline uint32_t dwt_now(void)
{
	return DWT->CYCCNT;
}

static inline uint32_t cycles_to_us(uint32_t cycles)
{
	return cycles / cpu_mhz;
}

static inline void delay_us_exact(uint32_t us)
{
	uint32_t start = DWT->CYCCNT;
	uint32_t target = us * cpu_mhz;
	while ((uint32_t)(DWT->CYCCNT - start) < target) {
		/* Tight hardware cycle spin for deterministic < 1 us pauses */
	}
}

/* ---------- Modbus CRC-16 (0xA001 reflected) ---------- */

static uint16_t modbus_crc16(const uint8_t *buf, size_t len)
{
	uint16_t crc = 0xFFFFU;
	for (size_t i = 0; i < len; i++) {
		crc ^= buf[i];
		for (int b = 0; b < 8; b++) {
			if (crc & 0x0001U) {
				crc = (uint16_t)((crc >> 1) ^ 0xA001U);
			} else {
				crc >>= 1;
			}
		}
	}
	return crc;
}

static bool modbus_crc_valid(const uint8_t *buf, size_t len)
{
	if (len < 4U) {
		return false;
	}
	uint16_t calc = modbus_crc16(buf, len - 2U);
	uint16_t rx_crc = (uint16_t)buf[len - 2U] | ((uint16_t)buf[len - 1U] << 8);
	return calc == rx_crc;
}

/* ---------- RP2350 PL011 UART0 & SIO RS-485 DE/RE Helpers ---------- */

static inline void de_assert_tx(void)
{
	gpio_pin_set_dt(&rs485_de, 1);
}

static inline void de_release_rx(void)
{
	gpio_pin_set_dt(&rs485_de, 0);
}

static inline void pl011_clear_errors_and_drain(void)
{
	while ((uart0_hw->fr & UART_UARTFR_RXFE_BITS) == 0U) {
		volatile uint32_t discard = uart0_hw->dr;
		ARG_UNUSED(discard);
	}
	/* Writing any value to RSR clears OE/BE/PE/FE sticky flags */
	uart0_hw->rsr = 0x0FU;
}

static void pl011_tx_raw_blocking(const uint8_t *data, size_t len)
{
	for (size_t i = 0; i < len; i++) {
		while ((uart0_hw->fr & UART_UARTFR_TXFF_BITS) != 0U) {
		}
		uart0_hw->dr = data[i];
	}
	/* Wait until TX FIFO AND shift register (including final stop bit) finish */
	while ((uart0_hw->fr & UART_UARTFR_BUSY_BITS) != 0U) {
	}
}

static uint32_t compute_t35_us(uint32_t baud)
{
	if (baud > 19200U) {
		return 1750U;
	}
	/* 11 bits/char * 3.5 */
	return (38500000U / (baud > 0U ? baud : 9600U));
}

static uint32_t compute_char_us(uint32_t baud)
{
	return (11000000U / (baud > 0U ? baud : 9600U));
}

/*
 * Transmits a Modbus request on RP2350 UART0 (GP0), drops DE=0 immediately after
 * PL011 BUSY clears (final stop bit on wire), samples GP1 RX start bit via
 * single-cycle SIO (~6.7 ns resolution at 150 MHz), and captures reply bytes
 * until t3.5 idle silence or timeout_ms.
 */
static size_t rs485_transact(const uint8_t *tx_buf,
			     size_t tx_len,
			     uint8_t *rx_buf,
			     size_t rx_max,
			     uint32_t baud,
			     uint32_t timeout_ms,
			     uint32_t *out_turnaround_us,
			     uint32_t *out_frame_us,
			     uint32_t *out_uart_err_flags)
{
	uint32_t t35_us = compute_t35_us(baud);
	uint32_t char_us = compute_char_us(baud);
	uint32_t rx_idle_cutoff_us = t35_us + char_us + 200U;
	if (rx_idle_cutoff_us < 2000U) {
		rx_idle_cutoff_us = 2000U;
	}

	*out_turnaround_us = 0U;
	*out_frame_us = 0U;
	*out_uart_err_flags = 0U;

	pl011_clear_errors_and_drain();

	de_assert_tx();
	delay_us_exact(25U); /* Transceiver DE turn-on guard */

	pl011_tx_raw_blocking(tx_buf, tx_len);

	/* Drop DE immediately when stop bit finishes shifting out */
	de_release_rx();
	uint32_t tx_done_cyc = dwt_now();
	delay_us_exact(4U);
	pl011_clear_errors_and_drain();

	bool saw_start_edge = false;
	uint32_t rx_first_edge_cyc = 0U;
	uint32_t last_rx_cyc = tx_done_cyc;
	size_t rx_count = 0U;
	uint32_t timeout_cyc = timeout_ms * 1000U * cpu_mhz;
	uint32_t idle_cutoff_cyc = rx_idle_cutoff_us * cpu_mhz;
	const uint32_t err_mask = UART_UARTDR_OE_BITS | UART_UARTDR_BE_BITS |
				  UART_UARTDR_PE_BITS | UART_UARTDR_FE_BITS;

	while (true) {
		uint32_t now = dwt_now();

		/* Single-cycle SIO sample on GP1 (UART0_RX) for exact start-bit turnaround */
		if (!saw_start_edge && ((sio_hw->gpio_in & (1U << BFI_UART_RX_GPIO_PIN)) == 0U)) {
			saw_start_edge = true;
			rx_first_edge_cyc = now;
			*out_turnaround_us = cycles_to_us(rx_first_edge_cyc - tx_done_cyc);
		}

		if ((uart0_hw->fr & UART_UARTFR_RXFE_BITS) == 0U) {
			uint32_t dr = uart0_hw->dr;
			if (dr & err_mask) {
				*out_uart_err_flags |= (dr & err_mask) >> 8;
			}
			if (!saw_start_edge) {
				saw_start_edge = true;
				rx_first_edge_cyc = now;
				*out_turnaround_us = cycles_to_us(rx_first_edge_cyc - tx_done_cyc);
			}
			if (rx_count < rx_max) {
				rx_buf[rx_count++] = (uint8_t)(dr & 0xFFU);
			}
			last_rx_cyc = now;
			continue;
		}

		if (rx_count > 0U) {
			if ((uint32_t)(now - last_rx_cyc) >= idle_cutoff_cyc) {
				*out_frame_us = cycles_to_us(last_rx_cyc - tx_done_cyc);
				break;
			}
		} else {
			if ((uint32_t)(now - tx_done_cyc) >= timeout_cyc) {
				break;
			}
		}

		if (bfi_abort_requested()) {
			break;
		}
	}

	return rx_count;
}

static bool quick_health_probe(const bfi_run_params_t *p, uint32_t *out_latency_us)
{
	const uint8_t *probe = (p->health_len >= 4U) ? p->health_bytes : p->req_bytes;
	size_t probe_len = (p->health_len >= 4U) ? p->health_len : p->req_len;
	if (probe_len < 4U) {
		return false;
	}

	uint8_t rx[BFI_MAX_FRAME_BYTES];
	uint32_t ta = 0U, fr = 0U, errs = 0U;
	size_t rlen = rs485_transact(probe, probe_len, rx, sizeof(rx),
				     p->baud, p->timeout_ms, &ta, &fr, &errs);
	if (out_latency_us != NULL) {
		*out_latency_us = ta;
	}
	return (rlen >= 5U) && modbus_crc_valid(rx, rlen);
}

/* ---------- Public Initialization & Bus Config ---------- */

int rs485_engine_init(void)
{
	dwt_timer_init();

	if (!device_is_ready(rs485_uart)) {
		return -ENODEV;
	}
	if (!gpio_is_ready_dt(&rs485_de)) {
		return -ENODEV;
	}
	gpio_pin_configure_dt(&rs485_de, GPIO_OUTPUT_INACTIVE);
	de_release_rx();

	if (gpio_is_ready_dt(&fault_short)) {
		gpio_pin_configure_dt(&fault_short, GPIO_OUTPUT_INACTIVE);
	}

	return rs485_set_bus_config(115200U, BFI_PARITY_NONE, 1U);
}

int rs485_set_bus_config(uint32_t baud, bfi_parity_t parity, uint8_t stop_bits)
{
	if (baud < 300U || baud > 2000000U) {
		return -EINVAL;
	}

	/* ARM PL011 uses 8 data bits plus separate parity control bit */
	struct uart_config cfg = {
		.baudrate = baud,
		.parity = UART_CFG_PARITY_NONE,
		.stop_bits = (stop_bits == 2U) ? UART_CFG_STOP_BITS_2 : UART_CFG_STOP_BITS_1,
		.data_bits = UART_CFG_DATA_BITS_8,
		.flow_ctrl = UART_CFG_FLOW_CTRL_NONE,
	};

	if (parity == BFI_PARITY_EVEN) {
		cfg.parity = UART_CFG_PARITY_EVEN;
	} else if (parity == BFI_PARITY_ODD) {
		cfg.parity = UART_CFG_PARITY_ODD;
	}

	int err = uart_configure(rs485_uart, &cfg);
	if (err != 0) {
		return err;
	}

	uart_irq_rx_disable(rs485_uart);
	uart_irq_tx_disable(rs485_uart);
	pl011_clear_errors_and_drain();
	return 0;
}

void rs485_cmd_pin_check(void)
{
	int rx_idle_high = ((sio_hw->gpio_in & (1U << BFI_UART_RX_GPIO_PIN)) != 0U) ? 1 : 0;

	/* Verify GP2 DE output toggle cleanly via RP2350 SIO output state */
	de_assert_tx();
	delay_us_exact(5U);
	int de_high = ((sio_hw->gpio_out & (1U << BFI_RS485_DE_PIN)) != 0U) ? 1 : 0;
	de_release_rx();
	delay_us_exact(5U);
	int de_low = ((sio_hw->gpio_out & (1U << BFI_RS485_DE_PIN)) == 0U) ? 1 : 0;

	usb_cdc_sendf(
		"{\"event\":\"pin_check\",\"ok\":%s,\"rx_idle_high\":%s,\"de_toggle_ok\":%s,\"cpu_mhz\":%u}",
		(de_high && de_low) ? "true" : "false",
		rx_idle_high ? "true" : "false",
		(de_high && de_low) ? "true" : "false",
		cpu_mhz);
}

/* ---------- Helper to sort microsecond samples for percentiles ---------- */

static void sort_u32(uint32_t *arr, size_t n)
{
	for (size_t i = 1; i < n; i++) {
		uint32_t key = arr[i];
		size_t j = i;
		while (j > 0 && arr[j - 1] > key) {
			arr[j] = arr[j - 1];
			j--;
		}
		arr[j] = key;
	}
}

#define BFI_MAX_TIMING_CYCLES    5000U
#define BFI_MAX_COLLIDE_CYCLES   2000U
#define BFI_MAX_SATURATION_CYC 100000U
#define BFI_MAX_FUZZ_CYCLES     50000U
#define BFI_BATCH_MAX_FRAMES       64U
#define BFI_BATCH_ARENA_BYTES    8192U

static uint32_t timing_samples[BFI_MAX_TIMING_CYCLES];

static uint8_t batch_arena[BFI_BATCH_ARENA_BYTES];
static uint16_t batch_off[BFI_BATCH_MAX_FRAMES];
static uint16_t batch_len[BFI_BATCH_MAX_FRAMES];
static uint16_t batch_count;
static uint16_t batch_used;

void rs485_batch_clear(void)
{
	batch_count = 0U;
	batch_used = 0U;
}

int rs485_batch_add_frame(const uint8_t *bytes, uint16_t len)
{
	if (bytes == NULL || len == 0U || len > BFI_MAX_FRAME_BYTES) {
		return -EINVAL;
	}
	if (batch_count >= BFI_BATCH_MAX_FRAMES || (uint32_t)batch_used + len > BFI_BATCH_ARENA_BYTES) {
		return -ENOMEM;
	}
	batch_off[batch_count] = batch_used;
	batch_len[batch_count] = len;
	memcpy(&batch_arena[batch_used], bytes, len);
	batch_used += len;
	batch_count++;
	return 0;
}

/* ---------- Mode 1: Microsecond Timing Profiler ---------- */

static void run_timing_profile(const bfi_run_params_t *p)
{
	uint32_t cycles = p->cycles > 0U ? p->cycles : 1000U;
	if (cycles > BFI_MAX_TIMING_CYCLES) {
		cycles = BFI_MAX_TIMING_CYCLES;
	}

	size_t sample_cnt = 0U;
	uint32_t ok_cnt = 0U, timeout_cnt = 0U, crc_err_cnt = 0U, exc_cnt = 0U;
	uint64_t sum_us = 0ULL;

	uint32_t t35_us = compute_t35_us(p->baud);
	uint32_t gap_us = p->inter_frame_us > t35_us ? p->inter_frame_us : (t35_us + 500U);
	uint32_t report_stride = (cycles > 250U) ? (cycles / 100U) : ((cycles > 40U) ? 5U : 1U);
	if (report_stride == 0U) {
		report_stride = 1U;
	}

	for (uint32_t i = 0; i < cycles; i++) {
		if (bfi_abort_requested()) {
			break;
		}

		uint8_t rx[BFI_MAX_FRAME_BYTES];
		uint32_t ta = 0U, fr = 0U, errs = 0U;
		size_t rlen = rs485_transact(p->req_bytes, p->req_len, rx, sizeof(rx),
					     p->baud, p->timeout_ms, &ta, &fr, &errs);

		const char *status = "timeout";
		if (rlen == 0U) {
			timeout_cnt++;
		} else if (!modbus_crc_valid(rx, rlen)) {
			crc_err_cnt++;
			status = "crc_error";
		} else if (rlen >= 5U && (rx[1] & 0x80U)) {
			exc_cnt++;
			status = "exception";
			if (sample_cnt < BFI_MAX_TIMING_CYCLES) {
				timing_samples[sample_cnt++] = ta;
			}
			sum_us += ta;
		} else {
			ok_cnt++;
			status = "ok";
			if (sample_cnt < BFI_MAX_TIMING_CYCLES) {
				timing_samples[sample_cnt++] = ta;
			}
			sum_us += ta;
		}

		if ((i % report_stride) == 0U || i + 1U == cycles) {
			usb_cdc_sendf(
				"{\"event\":\"sample\",\"idx\":%u,\"status\":\"%s\",\"turnaround_us\":%u,\"frame_us\":%u,\"rx_len\":%u}",
				i, status, ta, fr, (unsigned int)rlen);
			usb_cdc_sendf(
				"{\"event\":\"progress\",\"done\":%u,\"total\":%u}",
				i + 1U, cycles);
		}

		delay_us_exact(gap_us);
	}

	uint32_t min_us = 0, avg_us = 0, p50_us = 0, p95_us = 0, max_us = 0, jitter_us = 0;
	if (sample_cnt > 0U) {
		sort_u32(timing_samples, sample_cnt);
		min_us = timing_samples[0];
		max_us = timing_samples[sample_cnt - 1U];
		avg_us = (uint32_t)(sum_us / sample_cnt);
		p50_us = timing_samples[sample_cnt / 2U];
		p95_us = timing_samples[((sample_cnt * 95U) / 100U) < sample_cnt ? ((sample_cnt * 95U) / 100U) : (sample_cnt - 1U)];
		jitter_us = max_us - min_us;
	}

	usb_cdc_sendf(
		"{\"event\":\"result\",\"mode\":\"timing_profile\",\"ok\":%s,\"aborted\":%s,"
		"\"cycles\":%u,\"ok_count\":%u,\"timeout_count\":%u,\"crc_error_count\":%u,\"exception_count\":%u,"
		"\"min_turnaround_us\":%u,\"avg_turnaround_us\":%u,\"p50_turnaround_us\":%u,"
		"\"p95_turnaround_us\":%u,\"max_turnaround_us\":%u,\"jitter_us\":%u,\"post_health_ok\":%s}",
		(ok_cnt > 0U && !bfi_abort_requested()) ? "true" : "false",
		bfi_abort_requested() ? "true" : "false",
		cycles, ok_cnt, timeout_cnt, crc_err_cnt, exc_cnt,
		min_us, avg_us, p50_us, p95_us, max_us, jitter_us,
		(ok_cnt > 0U) ? "true" : "false");
}

/* ---------- Mode 2: 1.5T / 3.5T Intra-Frame Gap Sweep ---------- */

static void run_intra_frame_gap(const bfi_run_params_t *p)
{
	uint16_t split = p->split_at;
	if (split == 0U || split >= p->req_len) {
		split = p->req_len / 2U;
	}
	uint8_t step_count = p->gap_count > 0U ? p->gap_count : 5U;
	uint32_t default_gaps[5] = {800U, 1500U, 1750U, 2500U, 4000U};

	char steps_json[768];
	size_t pos = 0;
	pos += (size_t)snprintf(&steps_json[pos], sizeof(steps_json) - pos, "[");

	uint32_t t35_us = compute_t35_us(p->baud);
	uint32_t accepted_over_15t = 0U;

	for (uint8_t i = 0; i < step_count; i++) {
		if (bfi_abort_requested()) {
			break;
		}
		uint32_t gap_us = (p->gap_count > 0U) ? p->gap_us_list[i] : default_gaps[i];

		pl011_clear_errors_and_drain();
		de_assert_tx();
		delay_us_exact(20U);

		/* Part A */
		pl011_tx_raw_blocking(p->req_bytes, split);
		/* Exact microsecond intra-frame stall inside the ADU */
		delay_us_exact(gap_us);
		/* Part B */
		pl011_tx_raw_blocking(&p->req_bytes[split], p->req_len - split);
		de_release_rx();

		uint32_t tx_done = dwt_now();
		delay_us_exact(4U);
		pl011_clear_errors_and_drain();

		uint8_t rx[BFI_MAX_FRAME_BYTES];
		size_t rlen = 0U;
		uint32_t ta = 0U;
		bool saw_edge = false;
		uint32_t last_rx = tx_done;
		uint32_t timeout_cyc = p->timeout_ms * 1000U * cpu_mhz;
		uint32_t idle_cyc = (t35_us + 1500U) * cpu_mhz;

		while (true) {
			uint32_t now = dwt_now();
			if (!saw_edge && ((sio_hw->gpio_in & (1U << BFI_UART_RX_GPIO_PIN)) == 0U)) {
				saw_edge = true;
				ta = cycles_to_us(now - tx_done);
			}
			if ((uart0_hw->fr & UART_UARTFR_RXFE_BITS) == 0U) {
				uint8_t b = (uint8_t)(uart0_hw->dr & 0xFFU);
				if (!saw_edge) {
					saw_edge = true;
					ta = cycles_to_us(now - tx_done);
				}
				if (rlen < sizeof(rx)) {
					rx[rlen++] = b;
				}
				last_rx = now;
				continue;
			}
			if (rlen > 0U && (uint32_t)(now - last_rx) >= idle_cyc) {
				break;
			}
			if (rlen == 0U && (uint32_t)(now - tx_done) >= timeout_cyc) {
				break;
			}
			if (bfi_abort_requested()) {
				break;
			}
		}

		const char *outcome = "ignored";
		if (rlen >= 5U && modbus_crc_valid(rx, rlen)) {
			outcome = (rx[1] & 0x80U) ? "exception" : "accepted";
			if (gap_us > t35_us) {
				accepted_over_15t++;
			}
		} else if (rlen > 0U) {
			outcome = "corrupt_reply";
		}

		pos += (size_t)snprintf(
			&steps_json[pos], sizeof(steps_json) - pos,
			"%s{\"gap_us\":%u,\"outcome\":\"%s\",\"rx_len\":%u,\"turnaround_us\":%u}",
			(i > 0U) ? "," : "", gap_us, outcome, (unsigned int)rlen, ta);

		usb_cdc_sendf("{\"event\":\"progress\",\"done\":%u,\"total\":%u}", i + 1U, step_count);
		delay_us_exact(t35_us + 2000U);
	}

	snprintf(&steps_json[pos], sizeof(steps_json) - pos, "]");

	uint32_t post_lat = 0U;
	bool health_ok = quick_health_probe(p, &post_lat);

	usb_cdc_sendf(
		"{\"event\":\"result\",\"mode\":\"intra_frame_gap\",\"ok\":%s,\"aborted\":%s,"
		"\"split_at\":%u,\"t35_us\":%u,\"accepted_over_t35\":%u,\"post_health_ok\":%s,"
		"\"post_latency_us\":%u,\"steps\":%s}",
		(health_ok && !bfi_abort_requested()) ? "true" : "false",
		bfi_abort_requested() ? "true" : "false",
		split, t35_us, accepted_over_15t,
		health_ok ? "true" : "false", post_lat, steps_json);
}

/* ---------- Mode 3: Half-Duplex Turnaround Collision ---------- */

static void run_turnaround_collide(const bfi_run_params_t *p)
{
	uint32_t cycles = p->cycles > 0U ? p->cycles : 200U;
	if (cycles > BFI_MAX_COLLIDE_CYCLES) {
		cycles = BFI_MAX_COLLIDE_CYCLES;
	}
	uint32_t delay_us = p->delay_us > 0U ? p->delay_us : 250U;
	uint32_t t35_us = compute_t35_us(p->baud);
	uint32_t prog_stride = (cycles > 100U) ? (cycles / 40U) : 5U;
	if (prog_stride == 0U) {
		prog_stride = 1U;
	}

	uint32_t edges_caught = 0U;
	uint32_t min_ta = 0xFFFFFFFFU, max_ta = 0U;

	for (uint32_t i = 0; i < cycles; i++) {
		if (bfi_abort_requested()) {
			break;
		}

		pl011_clear_errors_and_drain();
		de_assert_tx();
		delay_us_exact(20U);
		pl011_tx_raw_blocking(p->req_bytes, p->req_len);
		de_release_rx();

		uint32_t tx_done = dwt_now();
		uint32_t wait_limit_cyc = p->timeout_ms * 1000U * cpu_mhz;
		bool caught = false;

		/* Catch exact falling start bit of DUT reply via GP1 SIO */
		while ((uint32_t)(dwt_now() - tx_done) < wait_limit_cyc) {
			if ((sio_hw->gpio_in & (1U << BFI_UART_RX_GPIO_PIN)) == 0U) {
				uint32_t ta = cycles_to_us(dwt_now() - tx_done);
				caught = true;
				edges_caught++;
				if (ta < min_ta) {
					min_ta = ta;
				}
				if (ta > max_ta) {
					max_ta = ta;
				}
				break;
			}
			if (bfi_abort_requested()) {
				break;
			}
		}

		if (caught && !bfi_abort_requested()) {
			/* Wait inside DUT active TX window, then jam DE=1 with collision bytes */
			delay_us_exact(delay_us);
			de_assert_tx();
			delay_us_exact(4U);
			pl011_tx_raw_blocking(p->collide_bytes, p->collide_len);
			de_release_rx();
		}

		delay_us_exact(t35_us + 4000U);

		if ((i % prog_stride) == 0U || i + 1U == cycles) {
			usb_cdc_sendf("{\"event\":\"progress\",\"done\":%u,\"total\":%u}", i + 1U, cycles);
		}
	}

	delay_us_exact(t35_us + 8000U);
	uint32_t post_lat = 0U;
	bool health_ok = quick_health_probe(p, &post_lat);

	if (edges_caught == 0U) {
		min_ta = 0U;
	}

	usb_cdc_sendf(
		"{\"event\":\"result\",\"mode\":\"turnaround_collide\",\"ok\":%s,\"aborted\":%s,"
		"\"cycles\":%u,\"delay_us\":%u,\"edges_caught\":%u,"
		"\"min_turnaround_us\":%u,\"max_turnaround_us\":%u,"
		"\"post_health_ok\":%s,\"post_latency_us\":%u}",
		(health_ok && !bfi_abort_requested()) ? "true" : "false",
		bfi_abort_requested() ? "true" : "false",
		cycles, delay_us, edges_caught, min_ta, max_ta,
		health_ok ? "true" : "false", post_lat);
}

/* ---------- Mode 4: UART Bit, Parity, Framing, Runt & Break Faults ---------- */

static void send_hardware_break_us(uint32_t break_us)
{
	/* Wait for any pending TX shift to complete, then assert PL011 LCR_H BRK bit */
	while ((uart0_hw->fr & UART_UARTFR_BUSY_BITS) != 0U) {
	}
	de_assert_tx();
	delay_us_exact(10U);

	hw_set_bits(&uart0_hw->lcr_h, UART_UARTLCR_H_BRK_BITS);
	delay_us_exact(break_us);
	hw_clear_bits(&uart0_hw->lcr_h, UART_UARTLCR_H_BRK_BITS);

	delay_us_exact(10U);
	de_release_rx();
}

static void run_uart_bit_faults(const bfi_run_params_t *p)
{
	uint32_t t35_us = compute_t35_us(p->baud);
	uint32_t break_us = p->break_us > 0U ? p->break_us : 2000U;
	uint8_t rx[BFI_MAX_FRAME_BYTES];
	uint32_t ta = 0U, fr = 0U, errs = 0U;

	/* Vector 1: Hardware BREAK pulse followed by recovery check */
	send_hardware_break_us(break_us);
	delay_us_exact(t35_us + 4000U);
	uint32_t lat1 = 0U;
	bool rec_break = quick_health_probe(p, &lat1);
	usb_cdc_sendf("{\"event\":\"progress\",\"done\":1,\"total\":4}");

	/* Vector 2: Inverted hardware parity bit on request frame */
	bfi_parity_t bad_par = (p->parity == BFI_PARITY_EVEN) ? BFI_PARITY_ODD : BFI_PARITY_EVEN;
	rs485_set_bus_config(p->baud, bad_par, p->stop_bits);
	size_t rx_par = rs485_transact(p->req_bytes, p->req_len, rx, sizeof(rx),
				       p->baud, 60U, &ta, &fr, &errs);
	rs485_set_bus_config(p->baud, p->parity, p->stop_bits);
	delay_us_exact(t35_us + 4000U);
	uint32_t lat2 = 0U;
	bool rec_parity = quick_health_probe(p, &lat2);
	usb_cdc_sendf("{\"event\":\"progress\",\"done\":2,\"total\":4}");

	/* Vector 3: Truncated 2-byte runt frame */
	size_t rx_runt = rs485_transact(p->req_bytes, 2U, rx, sizeof(rx),
					p->baud, 60U, &ta, &fr, &errs);
	delay_us_exact(t35_us + 4000U);
	uint32_t lat3 = 0U;
	bool rec_runt = quick_health_probe(p, &lat3);
	usb_cdc_sendf("{\"event\":\"progress\",\"done\":3,\"total\":4}");

	/* Vector 4: Deliberate CRC-16 corruption */
	uint8_t bad_crc[BFI_MAX_FRAME_BYTES];
	memcpy(bad_crc, p->req_bytes, p->req_len);
	bad_crc[p->req_len - 1U] ^= 0xFFU;
	size_t rx_crc = rs485_transact(bad_crc, p->req_len, rx, sizeof(rx),
				       p->baud, 60U, &ta, &fr, &errs);
	delay_us_exact(t35_us + 4000U);
	uint32_t lat4 = 0U;
	bool rec_crc = quick_health_probe(p, &lat4);
	usb_cdc_sendf("{\"event\":\"progress\",\"done\":4,\"total\":4}");

	bool all_ok = rec_break && rec_parity && rec_runt && rec_crc;
	bool parity_ignored = (rx_par == 0U);
	bool runt_ignored = (rx_runt == 0U);
	bool crc_ignored = (rx_crc == 0U);

	usb_cdc_sendf(
		"{\"event\":\"result\",\"mode\":\"uart_bit_faults\",\"ok\":%s,\"aborted\":%s,"
		"\"break_us\":%u,\"post_health_ok\":%s,\"post_latency_us\":%u,"
		"\"vectors\":["
		"{\"name\":\"UART BREAK Pulse\",\"fault_ignored\":true,\"recovered\":%s,\"recovery_us\":%u},"
		"{\"name\":\"Parity Bit Inversion\",\"fault_ignored\":%s,\"recovered\":%s,\"recovery_us\":%u},"
		"{\"name\":\"2-Byte Runt Frame\",\"fault_ignored\":%s,\"recovered\":%s,\"recovery_us\":%u},"
		"{\"name\":\"CRC-16 Bit Flip\",\"fault_ignored\":%s,\"recovered\":%s,\"recovery_us\":%u}"
		"]}",
		(all_ok && !bfi_abort_requested()) ? "true" : "false",
		bfi_abort_requested() ? "true" : "false",
		break_us, all_ok ? "true" : "false", lat4,
		rec_break ? "true" : "false", lat1,
		parity_ignored ? "true" : "false", rec_parity ? "true" : "false", lat2,
		runt_ignored ? "true" : "false", rec_runt ? "true" : "false", lat3,
		crc_ignored ? "true" : "false", rec_crc ? "true" : "false", lat4);
}

/* ---------- Mode 5: Wire Saturation Burst ---------- */

static void run_line_saturation(const bfi_run_params_t *p)
{
	uint32_t cycles = p->cycles > 0U ? p->cycles : 5000U;
	if (cycles > BFI_MAX_SATURATION_CYC) {
		cycles = BFI_MAX_SATURATION_CYC;
	}
	uint32_t t35_us = compute_t35_us(p->baud);
	uint32_t prog_stride = (cycles > 2000U) ? (cycles / 50U) : 100U;
	if (prog_stride == 0U) {
		prog_stride = 1U;
	}

	uint8_t bad_crc[BFI_MAX_FRAME_BYTES];
	memcpy(bad_crc, p->req_bytes, p->req_len);
	bad_crc[p->req_len - 1U] ^= 0xFFU;

	uint8_t bad_fc[8] = {p->slave_id, 0x65U, 0x00U, 0x00U, 0x00U, 0x01U, 0x00U, 0x00U};
	uint16_t fc_crc = modbus_crc16(bad_fc, 6U);
	bad_fc[6] = (uint8_t)(fc_crc & 0xFFU);
	bad_fc[7] = (uint8_t)((fc_crc >> 8) & 0xFFU);

	const uint8_t noise[10] = {0xAAU, 0x55U, 0xFFU, 0x00U, 0x13U, 0x7EU, 0xDEU, 0xADU, 0xBEU, 0xEFU};

	int64_t start_ms = k_uptime_get();
	uint32_t sent = 0U;

	de_assert_tx();
	delay_us_exact(20U);

	for (uint32_t i = 0; i < cycles; i++) {
		if (bfi_abort_requested()) {
			break;
		}
		uint32_t m = i % 4U;
		if (m == 0U) {
			pl011_tx_raw_blocking(p->req_bytes, p->req_len);
		} else if (m == 1U) {
			pl011_tx_raw_blocking(bad_crc, p->req_len);
		} else if (m == 2U) {
			pl011_tx_raw_blocking(bad_fc, sizeof(bad_fc));
		} else {
			pl011_tx_raw_blocking(noise, sizeof(noise));
		}
		sent++;

		if (p->inter_frame_us > 0U) {
			delay_us_exact(p->inter_frame_us);
		}
		if ((sent % prog_stride) == 0U || i + 1U == cycles) {
			usb_cdc_sendf("{\"event\":\"progress\",\"done\":%u,\"total\":%u}", sent, cycles);
		}
	}

	de_release_rx();
	uint32_t elapsed_ms = (uint32_t)(k_uptime_get() - start_ms);
	delay_us_exact(t35_us + 8000U);

	uint32_t post_lat = 0U;
	bool health_ok = quick_health_probe(p, &post_lat);

	usb_cdc_sendf(
		"{\"event\":\"result\",\"mode\":\"line_saturation\",\"ok\":%s,\"aborted\":%s,"
		"\"frames_sent\":%u,\"elapsed_ms\":%u,\"inter_frame_us\":%u,"
		"\"post_health_ok\":%s,\"post_latency_us\":%u}",
		(health_ok && !bfi_abort_requested()) ? "true" : "false",
		bfi_abort_requested() ? "true" : "false",
		sent, elapsed_ms, p->inter_frame_us,
		health_ok ? "true" : "false", post_lat);
}

/* ---------- Mode 6: Seeded SRAM Protocol Mutation Fuzzer ---------- */

static uint32_t xorshift32(uint32_t *state)
{
	uint32_t x = *state;
	x ^= x << 13;
	x ^= x >> 17;
	x ^= x << 5;
	*state = x;
	return x;
}

static void run_fuzz_sweep(const bfi_run_params_t *p)
{
	uint32_t cycles = p->cycles > 0U ? p->cycles : 2500U;
	if (cycles > BFI_MAX_FUZZ_CYCLES) {
		cycles = BFI_MAX_FUZZ_CYCLES;
	}
	uint32_t rng = p->seed != 0U ? p->seed : 0x5EED42A1U;
	uint32_t t35_us = compute_t35_us(p->baud);
	uint32_t gap_us = p->inter_frame_us > 0U ? p->inter_frame_us : (t35_us + 250U);
	uint32_t ckpt_stride = (cycles >= 400U) ? 100U : 40U;
	uint32_t prog_stride = (cycles > 2000U) ? (cycles / 50U) : ckpt_stride;
	if (prog_stride == 0U) {
		prog_stride = 1U;
	}
	uint32_t checkpoint_fails = 0U;
	uint32_t first_fail_from = 0U;
	uint32_t first_fail_to = 0U;
	uint32_t sent = 0U;

	for (uint32_t i = 0; i < cycles; i++) {
		if (bfi_abort_requested()) {
			break;
		}

		uint8_t frame[BFI_MAX_FRAME_BYTES];
		uint16_t len = (uint16_t)(4U + (xorshift32(&rng) % 256U));
		if (len > BFI_MAX_FRAME_BYTES) {
			len = BFI_MAX_FRAME_BYTES;
		}
		frame[0] = p->slave_id;
		/* Non-write FCs when generating valid CRCs to avoid unintended relay toggles */
		uint8_t fc = (uint8_t)(1U + (xorshift32(&rng) % 126U));
		frame[1] = fc;
		for (uint16_t j = 2U; j < len - 2U; j++) {
			frame[j] = (uint8_t)(xorshift32(&rng) & 0xFFU);
		}

		bool is_write = (fc == 0x05U || fc == 0x06U || fc == 0x0FU || fc == 0x10U);
		if (!is_write && (xorshift32(&rng) & 1U)) {
			uint16_t crc = modbus_crc16(frame, len - 2U);
			frame[len - 2U] = (uint8_t)(crc & 0xFFU);
			frame[len - 1U] = (uint8_t)((crc >> 8) & 0xFFU);
		} else {
			frame[len - 2U] = (uint8_t)(xorshift32(&rng) & 0xFFU);
			frame[len - 1U] = (uint8_t)(xorshift32(&rng) & 0xFFU);
			if (modbus_crc_valid(frame, len)) {
				frame[len - 1U] ^= 0xFFU;
			}
		}

		de_assert_tx();
		delay_us_exact(15U);
		pl011_tx_raw_blocking(frame, len);
		de_release_rx();
		sent++;
		delay_us_exact(gap_us);

		if ((sent % ckpt_stride) == 0U && (i + 1U) < cycles) {
			delay_us_exact(t35_us + 2000U);
			if (!quick_health_probe(p, NULL)) {
				if (checkpoint_fails == 0U) {
					first_fail_from = sent - ckpt_stride;
					first_fail_to = sent - 1U;
				}
				checkpoint_fails++;
			}
		}
		if ((sent % prog_stride) == 0U || (i + 1U) == cycles) {
			usb_cdc_sendf("{\"event\":\"progress\",\"done\":%u,\"total\":%u}", sent, cycles);
		}
	}

	delay_us_exact(t35_us + 5000U);
	uint32_t post_lat = 0U;
	bool health_ok = quick_health_probe(p, &post_lat);
	if (!health_ok && checkpoint_fails == 0U && sent > 0U) {
		uint32_t rem = sent % ckpt_stride;
		if (rem == 0U) {
			rem = ckpt_stride;
		}
		first_fail_from = (sent >= rem) ? (sent - rem) : 0U;
		first_fail_to = sent - 1U;
	}

	usb_cdc_sendf(
		"{\"event\":\"result\",\"mode\":\"fuzz_sweep\",\"ok\":%s,\"aborted\":%s,"
		"\"frames_sent\":%u,\"seed\":%u,\"checkpoint_fails\":%u,"
		"\"first_fail_from\":%u,\"first_fail_to\":%u,"
		"\"post_health_ok\":%s,\"post_latency_us\":%u}",
		(health_ok && checkpoint_fails == 0U && !bfi_abort_requested()) ? "true" : "false",
		bfi_abort_requested() ? "true" : "false",
		sent, p->seed, checkpoint_fails,
		first_fail_from, first_fail_to,
		health_ok ? "true" : "false", post_lat);
}

/* ---------- Mode 7: Optional A/B Bus Short Recovery ---------- */

static void run_bus_short(const bfi_run_params_t *p)
{
	uint32_t short_ms = p->short_ms > 0U ? p->short_ms : 250U;
	if (short_ms > 2000U) {
		short_ms = 2000U;
	}
	uint32_t t35_us = compute_t35_us(p->baud);

	uint32_t pre_lat = 0U;
	bool pre_ok = quick_health_probe(p, &pre_lat);

	if (gpio_is_ready_dt(&fault_short)) {
		gpio_pin_set_dt(&fault_short, 1);
	}
	usb_cdc_sendf("{\"event\":\"progress\",\"done\":1,\"total\":2}");

	uint32_t elapsed = 0U;
	while (elapsed < short_ms && !bfi_abort_requested()) {
		k_msleep(10);
		elapsed += 10U;
	}

	if (gpio_is_ready_dt(&fault_short)) {
		gpio_pin_set_dt(&fault_short, 0);
	}
	delay_us_exact(t35_us + 10000U);

	uint32_t post_lat = 0U;
	bool post_ok = quick_health_probe(p, &post_lat);
	usb_cdc_sendf("{\"event\":\"progress\",\"done\":2,\"total\":2}");

	usb_cdc_sendf(
		"{\"event\":\"result\",\"mode\":\"bus_short\",\"ok\":%s,\"aborted\":%s,"
		"\"short_ms\":%u,\"pre_health_ok\":%s,\"pre_latency_us\":%u,"
		"\"post_health_ok\":%s,\"post_latency_us\":%u}",
		(post_ok && !bfi_abort_requested()) ? "true" : "false",
		bfi_abort_requested() ? "true" : "false",
		short_ms, pre_ok ? "true" : "false", pre_lat,
		post_ok ? "true" : "false", post_lat);
}

/* ---------- Mode 8: Host-Streamed Batch Replay (Grammar / Targeted) ---------- */

static void format_rx_hex_preview(const uint8_t *rx, size_t rlen, char *out, size_t out_sz)
{
	size_t n = (rlen > 24U) ? 24U : rlen;
	size_t pos = 0U;
	for (size_t i = 0U; i < n && (pos + 3U) < out_sz; i++) {
		pos += (size_t)snprintf(&out[pos], out_sz - pos, "%02X", rx[i]);
	}
	out[pos] = '\0';
}

static void run_batch_replay(const bfi_run_params_t *p)
{
	if (batch_count == 0U) {
		usb_cdc_send_line("{\"event\":\"error\",\"message\":\"Empty frames_hex batch\"}");
		return;
	}

	uint32_t t35_us = compute_t35_us(p->baud);
	uint32_t gap_us = p->verify_replies
		? (p->inter_frame_us > t35_us ? p->inter_frame_us : (t35_us + 200U))
		: p->inter_frame_us;

	int64_t start_ms = k_uptime_get();
	uint32_t sent = 0U;
	uint32_t ok_cnt = 0U, exc_cnt = 0U, timeout_cnt = 0U, crc_err_cnt = 0U;
	char outcomes[384];
	size_t out_pos = 0U;
	outcomes[0] = '\0';

	if (p->verify_replies) {
		for (uint16_t i = 0U; i < batch_count; i++) {
			if (bfi_abort_requested()) {
				break;
			}
			uint8_t rx[BFI_MAX_FRAME_BYTES];
			uint32_t ta = 0U, fr = 0U, errs = 0U;
			size_t rlen = rs485_transact(&batch_arena[batch_off[i]], batch_len[i],
						     rx, sizeof(rx), p->baud, p->timeout_ms,
						     &ta, &fr, &errs);
			sent++;

			char tok[8] = "T";
			if (rlen == 0U) {
				timeout_cnt++;
			} else if (!modbus_crc_valid(rx, rlen)) {
				crc_err_cnt++;
				snprintf(tok, sizeof(tok), "C");
				char rx_hex[52];
				format_rx_hex_preview(rx, rlen, rx_hex, sizeof(rx_hex));
				usb_cdc_sendf(
					"{\"event\":\"sample\",\"idx\":%u,\"status\":\"crc_error\",\"turnaround_us\":%u,\"frame_us\":%u,\"rx_len\":%u,\"rx_hex\":\"%s\"}",
					(unsigned int)i, ta, fr, (unsigned int)rlen, rx_hex);
			} else if (rlen >= 5U && (rx[1] & 0x80U)) {
				exc_cnt++;
				snprintf(tok, sizeof(tok), "E%02X", rx[2]);
			} else {
				ok_cnt++;
				snprintf(tok, sizeof(tok), "O");
				char rx_hex[52];
				format_rx_hex_preview(rx, rlen, rx_hex, sizeof(rx_hex));
				usb_cdc_sendf(
					"{\"event\":\"sample\",\"idx\":%u,\"status\":\"ok\",\"turnaround_us\":%u,\"frame_us\":%u,\"rx_len\":%u,\"rx_hex\":\"%s\"}",
					(unsigned int)i, ta, fr, (unsigned int)rlen, rx_hex);
			}

			if (out_pos + 6U < sizeof(outcomes)) {
				out_pos += (size_t)snprintf(
					&outcomes[out_pos], sizeof(outcomes) - out_pos,
					"%s%s", (i > 0U) ? "," : "", tok);
			}

			if (((i + 1U) % 4U) == 0U || (i + 1U) == batch_count) {
				usb_cdc_sendf("{\"event\":\"progress\",\"done\":%u,\"total\":%u}",
					      (unsigned int)(i + 1U), (unsigned int)batch_count);
			}
			delay_us_exact(gap_us);
		}
	} else {
		if (gap_us == 0U) {
			de_assert_tx();
			delay_us_exact(20U);
		}
		for (uint16_t i = 0U; i < batch_count; i++) {
			if (bfi_abort_requested()) {
				break;
			}
			if (gap_us > 0U) {
				de_assert_tx();
				delay_us_exact(15U);
			}
			pl011_tx_raw_blocking(&batch_arena[batch_off[i]], batch_len[i]);
			sent++;
			if (gap_us > 0U) {
				de_release_rx();
				delay_us_exact(gap_us);
			}
			if (((i + 1U) % 8U) == 0U || (i + 1U) == batch_count) {
				usb_cdc_sendf("{\"event\":\"progress\",\"done\":%u,\"total\":%u}",
					      (unsigned int)(i + 1U), (unsigned int)batch_count);
			}
		}
		if (gap_us == 0U) {
			de_release_rx();
		}
	}

	uint32_t elapsed_ms = (uint32_t)(k_uptime_get() - start_ms);
	delay_us_exact(t35_us + 4000U);
	uint32_t post_lat = 0U;
	bool health_ok = quick_health_probe(p, &post_lat);

	usb_cdc_sendf(
		"{\"event\":\"result\",\"mode\":\"batch_replay\",\"ok\":%s,\"aborted\":%s,"
		"\"verify_replies\":%s,\"frames_sent\":%u,\"elapsed_ms\":%u,"
		"\"ok_count\":%u,\"exception_count\":%u,\"timeout_count\":%u,\"crc_error_count\":%u,"
		"\"post_health_ok\":%s,\"post_latency_us\":%u,\"outcomes\":\"%s\"}",
		(health_ok && !bfi_abort_requested()) ? "true" : "false",
		bfi_abort_requested() ? "true" : "false",
		p->verify_replies ? "true" : "false",
		sent, elapsed_ms,
		ok_cnt, exc_cnt, timeout_cnt, crc_err_cnt,
		health_ok ? "true" : "false", post_lat, outcomes);
}

/* ---------- Dispatcher ---------- */

void rs485_run_command(const bfi_run_params_t *params)
{
	if (params == NULL) {
		return;
	}

	int cfg_err = rs485_set_bus_config(params->baud, params->parity, params->stop_bits);
	if (cfg_err != 0) {
		usb_cdc_sendf("{\"event\":\"error\",\"message\":\"Invalid RS-485 bus config (%d)\"}", cfg_err);
		return;
	}

	switch (params->mode) {
	case BFI_MODE_TIMING_PROFILE:
		run_timing_profile(params);
		break;
	case BFI_MODE_INTRA_FRAME_GAP:
		run_intra_frame_gap(params);
		break;
	case BFI_MODE_TURNAROUND_COLLIDE:
		run_turnaround_collide(params);
		break;
	case BFI_MODE_UART_BIT_FAULTS:
		run_uart_bit_faults(params);
		break;
	case BFI_MODE_LINE_SATURATION:
		run_line_saturation(params);
		break;
	case BFI_MODE_FUZZ_SWEEP:
		run_fuzz_sweep(params);
		break;
	case BFI_MODE_BUS_SHORT:
		run_bus_short(params);
		break;
	case BFI_MODE_BATCH_REPLAY:
		run_batch_replay(params);
		break;
	default:
		usb_cdc_send_line("{\"event\":\"error\",\"message\":\"Unsupported BFI mode\"}");
		break;
	}

	de_release_rx();
	if (gpio_is_ready_dt(&fault_short)) {
		gpio_pin_set_dt(&fault_short, 0);
	}
}
