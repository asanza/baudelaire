#include "net_appliance.h"
#include "bfi_protocol.h"
#include "bfi_types.h"
#include "usb_cdc.h"
#include "web_assets.h"

#include <errno.h>
#include <string.h>

#include <zephyr/kernel.h>
#include <zephyr/net/dhcpv4_server.h>
#include <zephyr/net/http/server.h>
#include <zephyr/net/http/service.h>
#include <zephyr/net/net_if.h>
#include <zephyr/net/net_ip.h>
#include <zephyr/net/socket.h>
#include <zephyr/net/websocket.h>

#define APPLIANCE_IP      "192.168.7.1"
#define APPLIANCE_NETMASK "255.255.255.0"
#define DHCP_POOL_START   "192.168.7.10"
#define HTTP_PORT         80
#define MAX_WS_CLIENTS    2

typedef struct {
	int sock;
	bool active;
	char rx_acc[BFI_MAX_JSON_LINE];
	size_t rx_len;
} ws_client_slot_t;

static K_MUTEX_DEFINE(ws_clients_mutex);
static ws_client_slot_t ws_clients[MAX_WS_CLIENTS];
static uint8_t ws_upgrade_scratch[1024];

static uint16_t http_service_port = HTTP_PORT;
HTTP_SERVICE_DEFINE(bfi_http_service, "0.0.0.0", &http_service_port,
		    2, 4, NULL, NULL, NULL);

static int ws_endpoint_setup(int ws_sock, struct http_request_ctx *request_ctx, void *user_data);

static struct http_resource_detail_websocket ws_endpoint_detail = {
	.common = {
		.type = HTTP_RESOURCE_TYPE_WEBSOCKET,
		.bitmask_of_supported_http_methods = BIT(HTTP_GET),
	},
	.cb = ws_endpoint_setup,
	.data_buffer = ws_upgrade_scratch,
	.data_buffer_len = sizeof(ws_upgrade_scratch),
	.user_data = NULL,
};

HTTP_RESOURCE_DEFINE(bfi_ws_res, bfi_http_service, "/ws", &ws_endpoint_detail);

static void ws_slots_init(void)
{
	k_mutex_lock(&ws_clients_mutex, K_FOREVER);
	for (size_t i = 0; i < MAX_WS_CLIENTS; i++) {
		ws_clients[i].sock = -1;
		ws_clients[i].active = false;
		ws_clients[i].rx_len = 0U;
	}
	k_mutex_unlock(&ws_clients_mutex);
}

static void ws_close_slot_locked(size_t idx)
{
	if (ws_clients[idx].sock >= 0) {
		/* Sockets handed over by the HTTP server must be released with
		 * websocket_unregister(): it closes the websocket fd and the underlying
		 * TCP socket. websocket_disconnect() only closes the websocket fd, which
		 * leaked one net_context per session until new connections were refused.
		 */
		(void)websocket_unregister(ws_clients[idx].sock);
	}
	ws_clients[idx].sock = -1;
	ws_clients[idx].active = false;
	ws_clients[idx].rx_len = 0U;
}

static int ws_endpoint_setup(int ws_sock, struct http_request_ctx *request_ctx, void *user_data)
{
	ARG_UNUSED(request_ctx);
	ARG_UNUSED(user_data);

	k_mutex_lock(&ws_clients_mutex, K_FOREVER);

	int assigned = -1;
	for (size_t i = 0; i < MAX_WS_CLIENTS; i++) {
		if (!ws_clients[i].active) {
			ws_clients[i].sock = ws_sock;
			ws_clients[i].active = true;
			ws_clients[i].rx_len = 0U;
			assigned = (int)i;
			break;
		}
	}

	if (assigned < 0) {
		/* Evict oldest slot so reconnecting tabs always succeed */
		ws_close_slot_locked(0U);
		ws_clients[0].sock = ws_sock;
		ws_clients[0].active = true;
		ws_clients[0].rx_len = 0U;
		assigned = 0;
	}

	k_mutex_unlock(&ws_clients_mutex);
	return 0;
}

static void ws_broadcast_line(const char *line, size_t len)
{
	if (line == NULL || len == 0U) {
		return;
	}

	static char tx_buf[1540];
	size_t copy_len = len < (sizeof(tx_buf) - 2U) ? len : (sizeof(tx_buf) - 2U);
	memcpy(tx_buf, line, copy_len);
	if (tx_buf[copy_len - 1U] != '\n') {
		tx_buf[copy_len++] = '\n';
	}
	tx_buf[copy_len] = '\0';

	int target_socks[MAX_WS_CLIENTS];
	for (size_t i = 0; i < MAX_WS_CLIENTS; i++) {
		target_socks[i] = -1;
	}

	k_mutex_lock(&ws_clients_mutex, K_FOREVER);
	for (size_t i = 0; i < MAX_WS_CLIENTS; i++) {
		if (ws_clients[i].active && ws_clients[i].sock >= 0) {
			target_socks[i] = ws_clients[i].sock;
		}
	}
	k_mutex_unlock(&ws_clients_mutex);

	for (size_t i = 0; i < MAX_WS_CLIENTS; i++) {
		if (target_socks[i] < 0) {
			continue;
		}
		int ret = websocket_send_msg(target_socks[i],
					     (const uint8_t *)tx_buf,
					     copy_len,
					     WEBSOCKET_OPCODE_DATA_TEXT,
					     false,
					     true,
					     250);
		if (ret < 0) {
			k_mutex_lock(&ws_clients_mutex, K_FOREVER);
			if (ws_clients[i].active && ws_clients[i].sock == target_socks[i]) {
				ws_close_slot_locked(i);
			}
			k_mutex_unlock(&ws_clients_mutex);
		}
	}
}

static void ws_feed_rx_bytes(size_t slot_idx, const uint8_t *data, size_t data_len, bool msg_complete)
{
	ws_client_slot_t *slot = &ws_clients[slot_idx];

	for (size_t i = 0; i < data_len; i++) {
		char c = (char)data[i];
		if (c == '\r') {
			continue;
		}
		if (c == '\n') {
			if (slot->rx_len > 0U) {
				slot->rx_acc[slot->rx_len] = '\0';
				bfi_protocol_enqueue_line(slot->rx_acc);
				slot->rx_len = 0U;
			}
			continue;
		}
		if ((slot->rx_len + 1U) < sizeof(slot->rx_acc)) {
			slot->rx_acc[slot->rx_len++] = c;
		}
	}

	if (msg_complete && slot->rx_len > 0U) {
		slot->rx_acc[slot->rx_len] = '\0';
		bfi_protocol_enqueue_line(slot->rx_acc);
		slot->rx_len = 0U;
	}
}

static void ws_rx_thread_fn(void *p1, void *p2, void *p3)
{
	ARG_UNUSED(p1);
	ARG_UNUSED(p2);
	ARG_UNUSED(p3);

	static uint8_t chunk[512];

	while (true) {
		struct zsock_pollfd pfds[MAX_WS_CLIENTS];
		size_t slot_map[MAX_WS_CLIENTS];
		int nfds = 0;

		k_mutex_lock(&ws_clients_mutex, K_FOREVER);
		for (size_t i = 0; i < MAX_WS_CLIENTS; i++) {
			if (ws_clients[i].active && ws_clients[i].sock >= 0) {
				pfds[nfds].fd = ws_clients[i].sock;
				pfds[nfds].events = ZSOCK_POLLIN;
				pfds[nfds].revents = 0;
				slot_map[nfds] = i;
				nfds++;
			}
		}
		k_mutex_unlock(&ws_clients_mutex);

		if (nfds == 0) {
			k_msleep(25);
			continue;
		}

		int poll_rc = zsock_poll(pfds, nfds, 40);
		if (poll_rc <= 0) {
			continue;
		}

		for (int j = 0; j < nfds; j++) {
			if (pfds[j].revents == 0) {
				continue;
			}

			size_t slot_idx = slot_map[j];
			int sock = pfds[j].fd;

			if ((pfds[j].revents & (ZSOCK_POLLERR | ZSOCK_POLLHUP | ZSOCK_POLLNVAL)) != 0) {
				k_mutex_lock(&ws_clients_mutex, K_FOREVER);
				if (ws_clients[slot_idx].active && ws_clients[slot_idx].sock == sock) {
					ws_close_slot_locked(slot_idx);
				}
				k_mutex_unlock(&ws_clients_mutex);
				continue;
			}

			if ((pfds[j].revents & ZSOCK_POLLIN) != 0) {
				uint32_t msg_type = 0U;
				uint64_t remaining = 0U;
				int rx_len = websocket_recv_msg(sock, chunk, sizeof(chunk),
								&msg_type, &remaining, 0);
				if (rx_len < 0) {
					if (rx_len != -EAGAIN && rx_len != -EWOULDBLOCK) {
						k_mutex_lock(&ws_clients_mutex, K_FOREVER);
						if (ws_clients[slot_idx].active && ws_clients[slot_idx].sock == sock) {
							ws_close_slot_locked(slot_idx);
						}
						k_mutex_unlock(&ws_clients_mutex);
					}
					continue;
				}

				if ((msg_type & WEBSOCKET_FLAG_CLOSE) != 0U) {
					k_mutex_lock(&ws_clients_mutex, K_FOREVER);
					if (ws_clients[slot_idx].active && ws_clients[slot_idx].sock == sock) {
						ws_close_slot_locked(slot_idx);
					}
					k_mutex_unlock(&ws_clients_mutex);
					continue;
				}

				if (rx_len > 0) {
					ws_feed_rx_bytes(slot_idx, chunk, (size_t)rx_len, remaining == 0U);
				}
			}
		}
	}
}

K_THREAD_DEFINE(ws_rx_thread_id, 4096, ws_rx_thread_fn,
		NULL, NULL, NULL, 6, 0, 0);

int net_appliance_init(void)
{
	ws_slots_init();
	usb_cdc_register_ws_sink(ws_broadcast_line);

	struct net_if *iface = net_if_get_default();
	if (iface == NULL) {
		return -ENODEV;
	}

	struct net_in_addr ip_addr;
	struct net_in_addr netmask;
	struct net_in_addr pool_start;

	if (net_addr_pton(AF_INET, APPLIANCE_IP, &ip_addr) != 0 ||
	    net_addr_pton(AF_INET, APPLIANCE_NETMASK, &netmask) != 0 ||
	    net_addr_pton(AF_INET, DHCP_POOL_START, &pool_start) != 0) {
		return -EINVAL;
	}

	if (net_if_ipv4_addr_add(iface, &ip_addr, NET_ADDR_MANUAL, 0) == NULL) {
		return -ENOMEM;
	}
	(void)net_if_ipv4_set_netmask_by_addr(iface, &ip_addr, &netmask);

	(void)net_if_up(iface);

	int dhcp_rc = net_dhcpv4_server_start(iface, &pool_start);
	if (dhcp_rc != 0 && dhcp_rc != -EALREADY) {
		return dhcp_rc;
	}

	/* Ensure linker retains generated HTTP_RESOURCE_DEFINE static routes from web_assets.c */
	ARG_UNUSED(web_assets_count());

	return http_server_start();
}
