#include "bfi_protocol.h"
#include "bfi_types.h"
#include "rs485_engine.h"
#include "usb_cdc.h"

#include <zephyr/drivers/gpio.h>
#include <zephyr/kernel.h>

static const struct gpio_dt_spec status_led = GPIO_DT_SPEC_GET(DT_ALIAS(led0), gpios);
static const struct gpio_dt_spec key_btn = GPIO_DT_SPEC_GET(DT_ALIAS(sw0), gpios);
static struct gpio_callback key_cb_data;

static void on_key_pressed(const struct device *dev, struct gpio_callback *cb, uint32_t pins)
{
	ARG_UNUSED(dev);
	ARG_UNUSED(cb);
	ARG_UNUSED(pins);
	/* Hardware KEY button (PA0) triggers immediate emergency test abort */
	bfi_request_abort();
}

int main(void)
{
	if (gpio_is_ready_dt(&status_led)) {
		gpio_pin_configure_dt(&status_led, GPIO_OUTPUT_INACTIVE);
	}

	if (gpio_is_ready_dt(&key_btn)) {
		gpio_pin_configure_dt(&key_btn, GPIO_INPUT);
		gpio_pin_interrupt_configure_dt(&key_btn, GPIO_INT_EDGE_TO_ACTIVE);
		gpio_init_callback(&key_cb_data, on_key_pressed, BIT(key_btn.pin));
		gpio_add_callback(key_btn.port, &key_cb_data);
	}

	if (usb_cdc_init() != 0) {
		return -1;
	}

	if (rs485_engine_init() != 0) {
		return -1;
	}

	static char line_buf[BFI_MAX_JSON_LINE];
	bool led_state = false;

	while (true) {
		size_t len = usb_cdc_read_line(line_buf, sizeof(line_buf), 250);
		if (len > 0U) {
			if (gpio_is_ready_dt(&status_led)) {
				gpio_pin_set_dt(&status_led, 1);
			}
			bfi_protocol_handle_line(line_buf);
			if (gpio_is_ready_dt(&status_led)) {
				gpio_pin_set_dt(&status_led, 0);
			}
		} else {
			led_state = !led_state;
			if (gpio_is_ready_dt(&status_led)) {
				gpio_pin_set_dt(&status_led, led_state ? 1 : 0);
			}
		}
	}

	return 0;
}
