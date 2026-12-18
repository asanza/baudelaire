cmake_minimum_required(VERSION 3.20.0)

find_package(Zephyr REQUIRED HINTS $ENV{ZEPHYR_BASE})
project(baudelaire_bfi1)

zephyr_linker_sources(SECTIONS sections-rom.ld)
# Must sort before hal_rpi_pico's uninit_data.ld; see uninit-data-fix.ld
zephyr_linker_sources(DATA_SECTIONS SORT_KEY 0_bfi uninit-data-fix.ld)

target_sources(app PRIVATE
  src/main.c
  src/usb_cdc.c
  src/net_appliance.c
  src/web_assets.c
  src/bfi_protocol.c
  src/rs485_engine.c
)
