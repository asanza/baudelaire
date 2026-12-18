#ifndef USB_CDC_H_
#define USB_CDC_H_

#include <stdbool.h>
#include <stddef.h>

typedef void (*bfi_line_sink_t)(const char *line, size_t len);

int usb_cdc_init(void);
bool usb_cdc_is_dtr_ready(void);

/* Optional secondary NDJSON sink (used by the CDC-NCM WebSocket server) */
void usb_cdc_register_ws_sink(bfi_line_sink_t sink);

/* Non-blocking/timed line reader; returns length > 0 if a complete line was read, 0 on timeout */
size_t usb_cdc_read_line(char *out_buf, size_t max_len, int timeout_ms);

/* Thread-safe NDJSON line broadcaster -> USB CDC ACM + active WebSocket clients */
void usb_cdc_send_line(const char *line);
void usb_cdc_sendf(const char *fmt, ...);

/* Immediate abort signal updated directly on USB CDC or WebSocket RX */
bool bfi_abort_requested(void);
void bfi_clear_abort(void);
void bfi_request_abort(void);

#endif /* USB_CDC_H_ */
