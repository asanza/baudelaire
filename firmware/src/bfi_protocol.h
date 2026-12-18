#ifndef BFI_PROTOCOL_H_
#define BFI_PROTOCOL_H_

#include <stdbool.h>
#include <stddef.h>

void bfi_protocol_handle_line(const char *line);

/* Thread-safe ingress queue shared by USB CDC ACM serial and WebSocket /ws */
void bfi_protocol_enqueue_line(const char *line);
bool bfi_protocol_dequeue_line(char *out_buf, size_t max_len, int timeout_ms);

#endif /* BFI_PROTOCOL_H_ */
