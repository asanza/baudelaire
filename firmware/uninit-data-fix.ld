/*
 * Workaround for Zephyr's hal_rpi_pico uninit_data.ld (enabled by
 * CONFIG_PICOSDK_USE_RAND, which the RP2350 entropy driver selects once
 * networking is on). That snippet adds a NOLOAD `.uninitialized_data`
 * section in the middle of DATA_SECTIONS: it advances the RAM address but
 * not the flash load address, so z_data_copy() loads everything after it
 * (USB device context, USB class lists) 16 bytes off and usbd_* calls fail
 * with -EPERM at boot.
 *
 * Claim those input sections first, in a normal loaded data section, so the
 * HAL's NOLOAD section stays empty and the RAM/flash layouts stay in step.
 */
bfi_uninit_data_area : ALIGN_WITH_INPUT
{
	. = ALIGN(4);
	*(.uninitialized_data*)
} > RAM AT > FLASH
