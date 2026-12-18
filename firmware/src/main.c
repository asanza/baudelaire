#include "bfi_protocol.h"
#include "bfi_types.h"
#include "rs485_engine.h"
#include "usb_cdc.h"

#include <zephyr/drivers/gpio.h>
#include <zephyr/kernel.h>

/*
 * Pico 2 W routes its onboard green LED through the CYW43439 wireless chip.
 * In USB-only mode we keep wireless disabled and run purely over USB telemetry
 * and software abort commands, while optionally toggling led0/sw0 if a custom
 * board overlay attaches direct RP2350 GPIOs.
 */
#if DT_NODE_HAS_STATUS(DT_ALIAS(led0), okay)
static const struct gpio_dt_spec status_led = GPIO_DT_SPEC_GET(DT_ALIAS(led0), gpios);
#define HAS_DIRECT_LED 1
#else
#define HAS_DIRECT_LED 0
#endif

#if DT_NODE_HAS_STATUS(DT_ALIAS(sw0), okay)
static const struct gpio_dt_spec abort_btn = GPIO_DT_SPEC_GET(DT_ALIAS(sw0), gpios);
static struct gpio_callback abort_cb_data;

static void on_abort_btn_pressed(const struct device *dev, struct gpio_callback *cb, uint32_t pins)
{
	ARG_UNUSED(dev);
	ARG_UNUSED(cb);
	ARG_UNUSED(pins);
	bfi_request_abort();
}
#endif

int main(void)
{
#if HAS_DIRECT_LED
	if (gpio_is_ready_dt(&status_led)) {
		gpio_pin_configure_dt(&status_led, GPIO_OUTPUT_INACTIVE);
	}
#endif

#if DT_NODE_HAS_STATUS(DT_ALIAS(sw0), okay)
	if (gpio_is_ready_dt(&abort_btn)) {
		gpio_pin_configure_dt(&abort_btn, GPIO_INPUT);
		gpio_pin_interrupt_configure_dt(&abort_btn, GPIO_INT_EDGE_TO_ACTIVE);
		gpio_init_callback(&abort_cb_data, on_abort_btn_pressed, BIT(abort_btn.pin));
		gpio_add_callback(abort_btn.port, &abort_cb_data);
	}
#endif

	if (usb_cdc_init() != 0) {
		return -1;
	}

	if (rs485_engine_init() != 0) {
		return -1;
	}

	static char line_buf[BFI_MAX_JSON_LINE];
#if HAS_DIRECT_LED
	bool led_state = false;
#endif

	while (true) {
		size_t len = usb_cdc_read_line(line_buf, sizeof(line_buf), 250);
		if (len > 0U) {
#if HAS_DIRECT_LED
			if (gpio_is_ready_dt(&status_led)) {
				gpio_pin_set_dt(&status_led, 1);
			}
#endif
			bfi_protocol_handle_line(line_buf);
#if HAS_DIRECT_LED
			if (gpio_is_ready_dt(&status_led)) {
				gpio_pin_set_dt(&status_led, 0);
			}
#endif
		} else {
#if HAS_DIRECT_LED
			led_state = !led_state;
			if (gpio_is_ready_dt(&status_led)) {
				gpio_pin_set_dt(&status_led, led_state ? 1 : 0);
			}
#endif
		}
	}

	return 0;
}
