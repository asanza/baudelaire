#include "bfi_protocol.h"
#include "bfi_types.h"
#include "rs485_engine.h"
#include "usb_cdc.h"

#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <zephyr/drivers/hwinfo.h>
#include <zephyr/kernel.h>

#include <boot/picoboot_constants.h>
#include <pico/bootrom.h>

/* Shared zero-heap ingress queue fed by both USB CDC ACM and WebSocket /ws */
K_MSGQ_DEFINE(bfi_cmd_msgq, BFI_MAX_JSON_LINE, 2, 4);

/* ---------- Minimal Zero-Heap JSON Field Helpers ---------- */

static const char *find_json_key(const char *json, const char *key)
{
	char pattern[48];
	snprintf(pattern, sizeof(pattern), "\"%s\"", key);

	const char *p = json;
	while ((p = strstr(p, pattern)) != NULL) {
		p += strlen(pattern);
		while (*p == ' ' || *p == '\t') {
			p++;
		}
		if (*p == ':') {
			p++;
			while (*p == ' ' || *p == '\t') {
				p++;
			}
			return p;
		}
	}
	return NULL;
}

static bool json_get_str(const char *json, const char *key, char *out, size_t out_sz)
{
	const char *v = find_json_key(json, key);
	if (v == NULL || *v != '"') {
		return false;
	}
	v++;
	size_t i = 0U;
	while (*v != '\0' && *v != '"' && (i + 1U) < out_sz) {
		if (*v == '\\' && v[1] != '\0') {
			v++;
		}
		out[i++] = *v++;
	}
	out[i] = '\0';
	return true;
}

static bool json_get_u32(const char *json, const char *key, uint32_t *out)
{
	const char *v = find_json_key(json, key);
	if (v == NULL || (!isdigit((unsigned char)*v))) {
		return false;
	}
	*out = (uint32_t)strtoul(v, NULL, 10);
	return true;
}

static uint8_t json_get_u32_array(const char *json,
				  const char *key,
				  uint32_t *out,
				  uint8_t max_items)
{
	const char *v = find_json_key(json, key);
	if (v == NULL || *v != '[') {
		return 0U;
	}
	v++;
	uint8_t cnt = 0U;
	while (*v != '\0' && *v != ']' && cnt < max_items) {
		while (*v != '\0' && !isdigit((unsigned char)*v) && *v != ']') {
			v++;
		}
		if (*v == ']' || *v == '\0') {
			break;
		}
		char *endptr = NULL;
		out[cnt++] = (uint32_t)strtoul(v, &endptr, 10);
		if (endptr == v) {
			break;
		}
		v = endptr;
	}
	return cnt;
}

static int hex_nibble(char c)
{
	if (c >= '0' && c <= '9') {
		return c - '0';
	}
	if (c >= 'a' && c <= 'f') {
		return 10 + (c - 'a');
	}
	if (c >= 'A' && c <= 'F') {
		return 10 + (c - 'A');
	}
	return -1;
}

static uint16_t parse_hex_string(const char *hex, uint8_t *out, uint16_t max_bytes)
{
	uint16_t len = 0U;
	const char *p = hex;

	while (*p != '\0' && len < max_bytes) {
		while (*p == ' ' || *p == ':' || *p == '-') {
			p++;
		}
		if (*p == '\0') {
			break;
		}
		int hi = hex_nibble(p[0]);
		int lo = (p[1] != '\0') ? hex_nibble(p[1]) : -1;
		if (hi < 0 || lo < 0) {
			break;
		}
		out[len++] = (uint8_t)((hi << 4) | lo);
		p += 2;
	}
	return len;
}

static void build_default_fc03(uint8_t slave, uint8_t *out, uint16_t *out_len)
{
	out[0] = slave;
	out[1] = 0x03U;
	out[2] = 0x00U;
	out[3] = 0x00U;
	out[4] = 0x00U;
	out[5] = 0x01U;

	uint16_t crc = 0xFFFFU;
	for (int i = 0; i < 6; i++) {
		crc ^= out[i];
		for (int b = 0; b < 8; b++) {
			crc = (crc & 1U) ? (uint16_t)((crc >> 1) ^ 0xA001U) : (uint16_t)(crc >> 1);
		}
	}
	out[6] = (uint8_t)(crc & 0xFFU);
	out[7] = (uint8_t)((crc >> 8) & 0xFFU);
	*out_len = 8U;
}

static bool json_get_bool(const char *json, const char *key, bool default_val)
{
	const char *v = find_json_key(json, key);
	if (v == NULL) {
		return default_val;
	}
	if (strncmp(v, "true", 4) == 0 || *v == '1') {
		return true;
	}
	if (strncmp(v, "false", 5) == 0 || *v == '0') {
		return false;
	}
	return default_val;
}

static void parse_frames_hex_into_batch(const char *json, const char *key)
{
	rs485_batch_clear();
	const char *v = find_json_key(json, key);
	if (v == NULL || *v != '"') {
		return;
	}
	v++;

	uint8_t frame_buf[BFI_MAX_FRAME_BYTES];
	uint16_t flen = 0U;

	while (*v != '\0' && *v != '"') {
		if (*v == ';' || *v == ',' || *v == '|') {
			if (flen > 0U) {
				if (rs485_batch_add_frame(frame_buf, flen) != 0) {
					break;
				}
				flen = 0U;
			}
			v++;
			continue;
		}
		while (*v == ' ' || *v == ':' || *v == '-') {
			v++;
		}
		if (*v == '\0' || *v == '"' || *v == ';' || *v == ',' || *v == '|') {
			continue;
		}
		int hi = hex_nibble(v[0]);
		int lo = (v[1] != '\0') ? hex_nibble(v[1]) : -1;
		if (hi < 0 || lo < 0) {
			break;
		}
		if (flen < BFI_MAX_FRAME_BYTES) {
			frame_buf[flen++] = (uint8_t)((hi << 4) | lo);
		}
		v += 2;
	}

	if (flen > 0U) {
		(void)rs485_batch_add_frame(frame_buf, flen);
	}
}

static bfi_mode_t parse_mode(const char *mode_str)
{
	if (strcmp(mode_str, "timing_profile") == 0) {
		return BFI_MODE_TIMING_PROFILE;
	}
	if (strcmp(mode_str, "intra_frame_gap") == 0) {
		return BFI_MODE_INTRA_FRAME_GAP;
	}
	if (strcmp(mode_str, "turnaround_collide") == 0) {
		return BFI_MODE_TURNAROUND_COLLIDE;
	}
	if (strcmp(mode_str, "uart_bit_faults") == 0) {
		return BFI_MODE_UART_BIT_FAULTS;
	}
	if (strcmp(mode_str, "line_saturation") == 0) {
		return BFI_MODE_LINE_SATURATION;
	}
	if (strcmp(mode_str, "fuzz_sweep") == 0) {
		return BFI_MODE_FUZZ_SWEEP;
	}
	if (strcmp(mode_str, "bus_short") == 0) {
		return BFI_MODE_BUS_SHORT;
	}
	if (strcmp(mode_str, "batch_replay") == 0) {
		return BFI_MODE_BATCH_REPLAY;
	}
	return BFI_MODE_NONE;
}

static void send_hello_response(void)
{
	uint8_t uid[12] = {0};
	ssize_t uid_len = hwinfo_get_device_id(uid, sizeof(uid));
	char uid_hex[25] = "00000000";

	if (uid_len > 0) {
		size_t pos = 0U;
		for (ssize_t i = 0; i < uid_len && (pos + 3U) < sizeof(uid_hex); i++) {
			pos += (size_t)snprintf(&uid_hex[pos], sizeof(uid_hex) - pos, "%02X", uid[i]);
		}
	}

	usb_cdc_sendf(
		"{\"bfi\":\"%s\",\"ok\":true,\"board\":\"%s\",\"fw\":\"%s\",\"mcu\":\"%s\","
		"\"uid\":\"%s\",\"features\":[\"timing_profile\",\"1.5t_gap\",\"collide_us\","
		"\"uart_bit_faults\",\"line_saturation\",\"fuzz_sweep\",\"bus_short\",\"batch_replay\",\"pin_check\"]}",
		BFI_PROTO_VERSION, BFI_BOARD_NAME, BFI_FW_VERSION, BFI_MCU_NAME, uid_hex);
}

void bfi_protocol_handle_line(const char *line)
{
	if (line == NULL || line[0] != '{') {
		return;
	}

	char cmd[32] = {0};
	if (!json_get_str(line, "cmd", cmd, sizeof(cmd))) {
		usb_cdc_send_line("{\"event\":\"error\",\"message\":\"Missing cmd field\"}");
		return;
	}

	if (strcmp(cmd, "hello") == 0) {
		send_hello_response();
		return;
	}

	if (strcmp(cmd, "bootsel") == 0) {
		/* Reboot into the RP2350 UF2 bootloader so new firmware can be flashed without BOOTSEL */
		usb_cdc_send_line("{\"event\":\"bootsel\",\"ok\":true}");
		k_msleep(100);
		(void)rom_reboot(REBOOT2_FLAG_REBOOT_TYPE_BOOTSEL | REBOOT2_FLAG_NO_RETURN_ON_SUCCESS,
				 10, 0, 0);
		return;
	}

	if (strcmp(cmd, "ping") == 0) {
		usb_cdc_sendf("{\"bfi\":\"%s\",\"ok\":true,\"event\":\"pong\",\"uptime_ms\":%u}",
			      BFI_PROTO_VERSION, (uint32_t)k_uptime_get());
		return;
	}

	if (strcmp(cmd, "pin_check") == 0) {
		rs485_cmd_pin_check();
		return;
	}

	if (strcmp(cmd, "abort") == 0) {
		bfi_request_abort();
		usb_cdc_send_line("{\"event\":\"aborted\",\"ok\":true}");
		return;
	}

	if (strcmp(cmd, "run") == 0) {
		bfi_run_params_t params;
		memset(&params, 0, sizeof(params));

		char mode_str[32] = {0};
		if (!json_get_str(line, "mode", mode_str, sizeof(mode_str))) {
			usb_cdc_send_line("{\"event\":\"error\",\"message\":\"Missing mode field\"}");
			return;
		}

		params.mode = parse_mode(mode_str);
		if (params.mode == BFI_MODE_NONE) {
			usb_cdc_sendf("{\"event\":\"error\",\"message\":\"Unknown mode: %s\"}", mode_str);
			return;
		}

		uint32_t val = 0U;
		params.baud = json_get_u32(line, "baud", &val) ? val : 115200U;
		params.slave_id = (uint8_t)(json_get_u32(line, "slave", &val) ? val : 1U);
		params.stop_bits = (uint8_t)(json_get_u32(line, "stop_bits", &val) ? val : 1U);
		params.split_at = (uint16_t)(json_get_u32(line, "split_at", &val) ? val : 4U);
		params.delay_us = json_get_u32(line, "delay_us", &val) ? val : 250U;
		params.break_us = json_get_u32(line, "break_us", &val) ? val : 2000U;
		params.inter_frame_us = json_get_u32(line, "inter_frame_us", &val) ? val : 0U;
		params.short_ms = json_get_u32(line, "short_ms", &val) ? val : 250U;
		params.timeout_ms = json_get_u32(line, "timeout_ms", &val) ? val : 200U;
		if (params.timeout_ms < 20U) {
			params.timeout_ms = 20U;
		}
		params.cycles = json_get_u32(line, "cycles", &val) ? val : 0U;
		params.seed = json_get_u32(line, "seed", &val) ? val : 0x5EED42A1U;

		char parity_str[16] = "none";
		(void)json_get_str(line, "parity", parity_str, sizeof(parity_str));
		if (strcmp(parity_str, "even") == 0) {
			params.parity = BFI_PARITY_EVEN;
		} else if (strcmp(parity_str, "odd") == 0) {
			params.parity = BFI_PARITY_ODD;
		} else {
			params.parity = BFI_PARITY_NONE;
		}

		char hex_buf[560] = {0};
		if (json_get_str(line, "req_hex", hex_buf, sizeof(hex_buf))) {
			params.req_len = parse_hex_string(hex_buf, params.req_bytes, BFI_MAX_FRAME_BYTES);
		}
		if (params.req_len < 4U) {
			build_default_fc03(params.slave_id, params.req_bytes, &params.req_len);
		}

		memset(hex_buf, 0, sizeof(hex_buf));
		if (json_get_str(line, "health_hex", hex_buf, sizeof(hex_buf))) {
			params.health_len = parse_hex_string(hex_buf, params.health_bytes, BFI_MAX_FRAME_BYTES);
		}

		memset(hex_buf, 0, sizeof(hex_buf));
		if (json_get_str(line, "collide_hex", hex_buf, sizeof(hex_buf))) {
			params.collide_len = parse_hex_string(hex_buf, params.collide_bytes, BFI_MAX_FRAME_BYTES);
		}
		if (params.collide_len < 2U) {
			static const uint8_t def_collide[6] = {0x01U, 0x03U, 0x00U, 0x00U, 0xFFU, 0xFFU};
			memcpy(params.collide_bytes, def_collide, sizeof(def_collide));
			params.collide_len = sizeof(def_collide);
		}

		params.gap_count = json_get_u32_array(line, "gap_us_list",
						      params.gap_us_list, BFI_MAX_GAP_LIST);
		params.verify_replies = json_get_bool(line, "verify_replies", true);

		if (params.mode == BFI_MODE_BATCH_REPLAY) {
			parse_frames_hex_into_batch(line, "frames_hex");
		}

		bfi_clear_abort();
		rs485_run_command(&params);
		return;
	}

	usb_cdc_sendf("{\"event\":\"error\",\"message\":\"Unknown command: %s\"}", cmd);
}

void bfi_protocol_enqueue_line(const char *line)
{
	static K_MUTEX_DEFINE(enqueue_mutex);
	static char msg_slot[BFI_MAX_JSON_LINE];

	if (line == NULL || line[0] != '{') {
		return;
	}

	char cmd[32] = {0};
	if (json_get_str(line, "cmd", cmd, sizeof(cmd)) && strcmp(cmd, "abort") == 0) {
		bfi_request_abort();
		usb_cdc_send_line("{\"event\":\"aborted\",\"ok\":true}");
		return;
	}

	k_mutex_lock(&enqueue_mutex, K_FOREVER);

	size_t len = strlen(line);
	if (len >= sizeof(msg_slot)) {
		len = sizeof(msg_slot) - 1U;
	}
	memcpy(msg_slot, line, len);
	msg_slot[len] = '\0';

	int rc = k_msgq_put(&bfi_cmd_msgq, msg_slot, K_NO_WAIT);
	k_mutex_unlock(&enqueue_mutex);

	if (rc != 0) {
		usb_cdc_send_line("{\"event\":\"error\",\"message\":\"Probe busy executing active RS-485 test\"}");
	}
}

bool bfi_protocol_dequeue_line(char *out_buf, size_t max_len, int timeout_ms)
{
	static char slot[BFI_MAX_JSON_LINE];

	if (k_msgq_get(&bfi_cmd_msgq, slot, K_MSEC(timeout_ms)) != 0) {
		return false;
	}

	size_t copy_len = strlen(slot);
	if (copy_len >= max_len) {
		copy_len = max_len - 1U;
	}
	memcpy(out_buf, slot, copy_len);
	out_buf[copy_len] = '\0';
	return copy_len > 0U;
}

