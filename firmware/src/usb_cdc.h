#ifndef USB_CDC_H_
#define USB_CDC_H_

#include <stdbool.h>
#include <stddef.h>

int usb_cdc_init(void);
bool usb_cdc_is_dtr_ready(void);

/* Non-blocking/timed line reader; returns length > 0 if a complete line was read, 0 on timeout */
size_t usb_cdc_read_line(char *out_buf, size_t max_len, int timeout_ms);

/* Thread-safe NDJSON line sender (appends \n automatically if missing) */
void usb_cdc_send_line(const char *line);
void usb_cdc_sendf(const char *fmt, ...);

/* Immediate abort signal updated directly on USB RX */
bool bfi_abort_requested(void);
void bfi_clear_abort(void);
void bfi_request_abort(void);

#endif /* USB_CDC_H_ */
