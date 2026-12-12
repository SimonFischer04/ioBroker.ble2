/** Device Manager's standard commands are used by the Bridges tab. */
export const DEVICE_MANAGER_PREFIX = "dm:";

/** Gives the Devices tab its own list and actions within the same instance. */
export const BLUETOOTH_DEVICES_PREFIX = "dm:devices:";

/**
 * Routes a Device Manager command to the Bluetooth device inventory.
 *
 * @param command A standard Device Manager command.
 */
export function bluetoothDevicesCommand(command: string): string {
	return (
		BLUETOOTH_DEVICES_PREFIX + command.slice(DEVICE_MANAGER_PREFIX.length)
	);
}
