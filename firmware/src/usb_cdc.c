#include "usb_cdc.h"
#include "bfi_types.h"

#include <stdarg.h>
#include <stdio.h>
#include <string.h>

#include <zephyr/device.h>
#include <zephyr/drivers/uart.h>
#include <zephyr/kernel.h>
#include <zephyr/sys/atomic.h>
#include <zephyr/sys/ring_buffer.h>
#include <zephyr/usb/usbd.h>

#define CDC_RX_RING_SIZE 4096
#define CDC_TX_RING_SIZE 4096

RING_BUF_DECLARE(cdc_rx_ring, CDC_RX_RING_SIZE);
RING_BUF_DECLARE(cdc_tx_ring, CDC_TX_RING_SIZE);

static K_MUTEX_DEFINE(tx_mutex);
static K_SEM_DEFINE(rx_line_sem, 0, 32);

static atomic_t abort_flag = ATOMIC_INIT(0);
static const struct device *cdc_dev;
static bfi_line_sink_t ws_line_sink;

/* Lightweight line-peek buffer inside RX ISR to catch "abort" immediately */
static char isr_peek[96];
static size_t isr_peek_len;

/* Zephyr Next-Gen USB Composite Device Context (RP2350 Native USB: CDC NCM + CDC ACM) */
USBD_DEVICE_DEFINE(bfi_usbd,
		   DEVICE_DT_GET(DT_NODELABEL(zephyr_udc0)),
		   0x2FE3, 0x0100);

USBD_DESC_LANG_DEFINE(bfi_lang);
USBD_DESC_MANUFACTURER_DEFINE(bfi_mfr, "Baudelaire Open Hardware");
USBD_DESC_PRODUCT_DEFINE(bfi_product, "Baudelaire BFI-1 Probe & Web Appliance");
USBD_DESC_CONFIG_DEFINE(bfi_fs_cfg_desc, "BFI-1 USB Composite (NCM + ACM)");
USBD_CONFIGURATION_DEFINE(bfi_fs_config,
			  USB_SCD_SELF_POWERED,
			  250,
			  &bfi_fs_cfg_desc);

bool bfi_abort_requested(void)
{
	return atomic_get(&abort_flag) != 0;
}

void bfi_clear_abort(void)
{
	atomic_set(&abort_flag, 0);
}

void bfi_request_abort(void)
{
	atomic_set(&abort_flag, 1);
}

void usb_cdc_register_ws_sink(bfi_line_sink_t sink)
{
	k_mutex_lock(&tx_mutex, K_FOREVER);
	ws_line_sink = sink;
	k_mutex_unlock(&tx_mutex);
}

static void cdc_irq_handler(const struct device *dev, void *user_data)
{
	ARG_UNUSED(user_data);

	/* uart_irq_update() returns void since Zephyr 4.x and must be called
	 * before every uart_irq_is_pending() check to refresh the IRQ flags.
	 */
	while (true) {
		uart_irq_update(dev);
		if (!uart_irq_is_pending(dev)) {
			break;
		}

		if (uart_irq_rx_ready(dev)) {
			uint8_t buf[64];
			int recv_len = uart_fifo_read(dev, buf, sizeof(buf));
			if (recv_len > 0) {
				(void)ring_buf_put(&cdc_rx_ring, buf, (uint32_t)recv_len);
				for (int i = 0; i < recv_len; i++) {
					char c = (char)buf[i];
					if (c == '\n' || c == '\r') {
						isr_peek[isr_peek_len] = '\0';
						if (strstr(isr_peek, "\"abort\"") != NULL) {
							atomic_set(&abort_flag, 1);
						}
						isr_peek_len = 0;
						k_sem_give(&rx_line_sem);
					} else if (isr_peek_len + 1 < sizeof(isr_peek)) {
						isr_peek[isr_peek_len++] = c;
					}
				}
			}
		}

		if (uart_irq_tx_ready(dev)) {
			/* Hand the FIFO only what it accepts and leave the rest queued for
			 * the next TX-ready callback. Never wait for space here: this
			 * callback runs on the same work queue that drains the CDC ACM
			 * FIFO, so busy-waiting for it deadlocks that cooperative queue
			 * and starves every other thread (USB, network, main).
			 */
			uint8_t *chunk;
			uint32_t claimed = ring_buf_get_claim(&cdc_tx_ring, &chunk, 64U);

			if (claimed > 0U) {
				int wrote = uart_fifo_fill(dev, chunk, (int)claimed);

				(void)ring_buf_get_finish(&cdc_tx_ring, wrote > 0 ? (uint32_t)wrote : 0U);
			} else {
				uart_irq_tx_disable(dev);
			}
		}
	}
}

int usb_cdc_init(void)
{
	int err;

	cdc_dev = DEVICE_DT_GET(DT_NODELABEL(cdc_acm_uart0));
	if (!device_is_ready(cdc_dev)) {
		return -ENODEV;
	}

	err = usbd_add_descriptor(&bfi_usbd, &bfi_lang);
	if (err != 0) {
		return err;
	}

	err = usbd_add_descriptor(&bfi_usbd, &bfi_mfr);
	if (err != 0) {
		return err;
	}

	err = usbd_add_descriptor(&bfi_usbd, &bfi_product);
	if (err != 0) {
		return err;
	}

	err = usbd_add_configuration(&bfi_usbd, USBD_SPEED_FS, &bfi_fs_config);
	if (err != 0) {
		return err;
	}

	/* Register both CDC NCM Ethernet and CDC ACM Serial onto composite config 1 */
	err = usbd_register_all_classes(&bfi_usbd, USBD_SPEED_FS, 1, NULL);
	if (err != 0) {
		return err;
	}

	/* Mark USB composite IAD triple (Miscellaneous / Common Class / IAD) for Windows/macOS/Linux */
	(void)usbd_device_set_code_triple(&bfi_usbd, USBD_SPEED_FS,
					  USB_BCC_MISCELLANEOUS, 0x02, 0x01);

	err = usbd_init(&bfi_usbd);
	if (err != 0) {
		return err;
	}

	err = usbd_enable(&bfi_usbd);
	if (err != 0) {
		return err;
	}

	uart_irq_callback_user_data_set(cdc_dev, cdc_irq_handler, NULL);
	uart_irq_rx_enable(cdc_dev);

	return 0;
}

bool usb_cdc_is_dtr_ready(void)
{
	uint32_t dtr = 0;

	if (cdc_dev == NULL) {
		return false;
	}
	if (uart_line_ctrl_get(cdc_dev, UART_LINE_CTRL_DTR, &dtr) != 0) {
		return true;
	}
	return dtr != 0;
}

size_t usb_cdc_read_line(char *out_buf, size_t max_len, int timeout_ms)
{
	static char line_acc[BFI_MAX_JSON_LINE];
	static size_t line_len;

	int64_t deadline = k_uptime_get() + timeout_ms;

	while (true) {
		uint8_t ch;
		while (ring_buf_get(&cdc_rx_ring, &ch, 1) == 1) {
			if (ch == '\r') {
				continue;
			}
			if (ch == '\n') {
				if (line_len == 0) {
					continue;
				}
				size_t copy_len = line_len < (max_len - 1) ? line_len : (max_len - 1);
				memcpy(out_buf, line_acc, copy_len);
				out_buf[copy_len] = '\0';
				line_len = 0;
				return copy_len;
			}
			if (line_len + 1 < sizeof(line_acc)) {
				line_acc[line_len++] = (char)ch;
			}
		}

		int64_t rem = deadline - k_uptime_get();
		if (rem <= 0) {
			return 0;
		}
		(void)k_sem_take(&rx_line_sem, K_MSEC((int32_t)rem));
	}
}

void usb_cdc_send_line(const char *line)
{
	if (line == NULL) {
		return;
	}

	size_t len = strlen(line);
	if (len == 0) {
		return;
	}

	k_mutex_lock(&tx_mutex, K_FOREVER);

	/* Forward to USB CDC ACM serial when attached and ready; never stall WebSocket if serial isn't opened */
	if (cdc_dev != NULL && usb_cdc_is_dtr_ready()) {
		size_t offset = 0;
		int retries = 0;
		while (offset < len && retries < 15) {
			uint32_t put = ring_buf_put(&cdc_tx_ring,
						    (const uint8_t *)&line[offset],
						    (uint32_t)(len - offset));
			offset += put;
			uart_irq_tx_enable(cdc_dev);
			if (offset < len) {
				k_msleep(1);
				retries++;
			}
		}

		if (offset == len && line[len - 1] != '\n') {
			uint8_t nl = '\n';
			(void)ring_buf_put(&cdc_tx_ring, &nl, 1);
			uart_irq_tx_enable(cdc_dev);
		}
	}

	if (ws_line_sink != NULL) {
		ws_line_sink(line, len);
	}

	k_mutex_unlock(&tx_mutex);
}

void usb_cdc_sendf(const char *fmt, ...)
{
	char buf[1536];
	va_list ap;

	va_start(ap, fmt);
	int n = vsnprintf(buf, sizeof(buf), fmt, ap);
	va_end(ap);

	if (n > 0) {
		usb_cdc_send_line(buf);
	}
}
