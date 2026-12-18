#ifndef NET_APPLIANCE_H_
#define NET_APPLIANCE_H_

/* Initializes USB CDC NCM IPv4 (192.168.7.1), DHCPv4 server (192.168.7.10+), HTTP server & /ws bridge */
int net_appliance_init(void);

#endif /* NET_APPLIANCE_H_ */
