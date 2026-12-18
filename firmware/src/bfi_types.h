#ifndef BFI_TYPES_H_
#define BFI_TYPES_H_

#include <stdbool.h>
#include <stdint.h>

#define BFI_PROTO_VERSION "1.0"
#define BFI_BOARD_NAME    "BFI-1-Pico2W-RP2350"
#define BFI_MCU_NAME      "RP2350A Cortex-M33"
#define BFI_FW_VERSION    "1.0.0"

#define BFI_MAX_FRAME_BYTES 264
#define BFI_MAX_GAP_LIST    16
#define BFI_MAX_JSON_LINE   6144

typedef enum {
	BFI_PARITY_NONE = 0,
	BFI_PARITY_EVEN = 1,
	BFI_PARITY_ODD  = 2,
} bfi_parity_t;

typedef enum {
	BFI_MODE_NONE = 0,
	BFI_MODE_TIMING_PROFILE,
	BFI_MODE_INTRA_FRAME_GAP,
	BFI_MODE_TURNAROUND_COLLIDE,
	BFI_MODE_UART_BIT_FAULTS,
	BFI_MODE_LINE_SATURATION,
	BFI_MODE_FUZZ_SWEEP,
	BFI_MODE_BUS_SHORT,
	BFI_MODE_BATCH_REPLAY,
} bfi_mode_t;

typedef struct {
	bfi_mode_t mode;
	uint32_t baud;
	bfi_parity_t parity;
	uint8_t stop_bits;
	uint8_t slave_id;

	uint8_t req_bytes[BFI_MAX_FRAME_BYTES];
	uint16_t req_len;

	uint8_t health_bytes[BFI_MAX_FRAME_BYTES];
	uint16_t health_len;

	uint8_t collide_bytes[BFI_MAX_FRAME_BYTES];
	uint16_t collide_len;

	uint16_t split_at;
	uint32_t gap_us_list[BFI_MAX_GAP_LIST];
	uint8_t gap_count;

	uint32_t delay_us;
	uint32_t break_us;
	uint32_t inter_frame_us;
	uint32_t short_ms;
	uint32_t timeout_ms;
	uint32_t cycles;
	uint32_t seed;
	bool verify_replies;
} bfi_run_params_t;

#endif /* BFI_TYPES_H_ */
