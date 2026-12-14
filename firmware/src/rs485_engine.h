#ifndef RS485_ENGINE_H_
#define RS485_ENGINE_H_

#include "bfi_types.h"

int rs485_engine_init(void);
int rs485_set_bus_config(uint32_t baud, bfi_parity_t parity, uint8_t stop_bits);

/* Hardware diagnostic & mode runners (stream NDJSON progress/sample/result events) */
void rs485_cmd_pin_check(void);
void rs485_run_command(const bfi_run_params_t *params);

void rs485_batch_clear(void);
int rs485_batch_add_frame(const uint8_t *bytes, uint16_t len);

#endif /* RS485_ENGINE_H_ */
