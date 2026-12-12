import type { ActionContext, JsonFormSchema } from "@iobroker/dm-utils";
import { detectHciPorts, getHciOptions, parseHciIndex } from "../lib/hci-ports";
import {
	isScanTimingValid,
	MAX_SCAN_INTERVAL,
	MAX_SCAN_WINDOW,
} from "../lib/scan-cycle";

type HostBluetoothSettings = Pick<
	ioBroker.AdapterConfig,
	"localScanner" | "hciDevice" | "scanIntervalMinutes" | "scanWindowSeconds"
>;

/**
 * Shows the host scanner form and validates changes to the instance settings.
 *
 * @param context The Device Manager action.
 * @param config The current host scanner settings.
 */
export async function editHostBluetooth(
	context: ActionContext,
	config: HostBluetoothSettings,
): Promise<Partial<HostBluetoothSettings> | undefined> {
	const hciDevice = parseHciIndex(config.hciDevice) ?? 0;
	const options = getHciOptions(
		await detectHciPorts().catch(() => []),
		hciDevice,
	);
	const schema: JsonFormSchema = {
		type: "panel",
		items: {
			localScanner: {
				type: "checkbox",
				label: "Use the Bluetooth adapter of this host",
				help: "Saving restarts the BLE adapter.",
			},
			hciDevice: {
				...(options.length > 0
					? { type: "select", options }
					: {
							type: "text",
							help: "Enter the number after hci, for example 0 for hci0.",
						}),
				label: "Bluetooth adapter",
				disabled: "!data.localScanner",
			},
			scanIntervalMinutes: {
				type: "number",
				label: "Local scan interval [min]",
				help: "Minutes between scan starts. Set to 0 for continuous scanning.",
				min: 0,
				max: MAX_SCAN_INTERVAL / 60,
				step: 1,
				disabled: "!data.localScanner",
			},
			scanWindowSeconds: {
				type: "number",
				label: "Local scan duration [s]",
				min: 1,
				max: MAX_SCAN_WINDOW,
				step: 1,
				hidden: "!data.scanIntervalMinutes",
				disabled: "!data.localScanner",
			},
		},
	};
	const form = await context.showForm(schema, {
		title: "Host Bluetooth",
		ignoreApplyDisabled: config.localScanner === null,
		data: {
			localScanner: config.localScanner !== false,
			hciDevice,
			scanIntervalMinutes: config.scanIntervalMinutes ?? 0,
			scanWindowSeconds: config.scanWindowSeconds ?? 10,
		},
	});
	if (!form) {
		return;
	}
	if (form.localScanner === false) {
		return { localScanner: false };
	}
	const selected = parseHciIndex(form.hciDevice);
	if (form.localScanner !== true || selected === undefined) {
		await context.showMessage(
			"Select a Bluetooth adapter or enter a valid HCI number.",
		);
		return;
	}
	const interval = form.scanIntervalMinutes;
	const duration = interval === 0 ? 10 : form.scanWindowSeconds;
	if (
		!Number.isInteger(interval) ||
		!isScanTimingValid(interval * 60, duration)
	) {
		await context.showMessage(
			"Use whole numbers and a scan duration shorter than the scan interval.",
		);
		return;
	}
	return {
		localScanner: true,
		hciDevice: selected,
		scanIntervalMinutes: interval,
		...(interval > 0 && { scanWindowSeconds: duration }),
	};
}
