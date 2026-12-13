import type { AdvertisementData, PeripheralInfo } from "./advertisement";

/** How long a device is remembered after its last packet */
const DEFAULT_MAX_AGE_MS = 10 * 60_000;
/** Most devices remembered at the same time */
const DEFAULT_MAX_DEVICES = 4096;
/** Most service UUIDs remembered per device */
const MAX_SERVICE_UUIDS = 32;

/** What a device sent in earlier packets */
interface DeviceDescription {
	localName?: string;
	txPowerLevel?: number;
	serviceUuids: string[];
	lastSeen: number;
}

/**
 * Fills in what a device sent in an earlier packet, as noble does for the local controller.
 *
 * Many devices put their name (and sometimes service UUIDs or the transmit power) only into
 * the scan response, the measurements only into the advertisement. A Bluetooth proxy may
 * deliver both as separate packets, so without this the packets with the measurements never
 * carry the name.
 *
 * The packet type (advertisement or scan response) is not known here: the ESPHome firmware
 * forwards the AD structures of a scan result but not its event type (see
 * esphome/components/esp32_ble_tracker/esp32_ble_tracker.cpp, process_scan_result_(), and
 * BluetoothLERawAdvertisement in esphome/components/api/api.proto). So the packets are combined
 * by field, not by type, and nothing waits for a scan response.
 *
 * This follows Home Assistant, which does the same in its shared layer for all remote scanners
 * (ESPHome, Shelly, ...), not in the ESPHome integration: habluetooth, BaseHaRemoteScanner.
 * _async_on_advertisement_internal() in src/habluetooth/base_scanner.py. Like there:
 * - the name is the longest one seen, so the complete name wins over a shortened one,
 * - the service UUIDs of all packets are combined,
 * - the newest transmit power wins.
 *
 * Unlike there, service and manufacturer data stay exactly as received. Home Assistant merges
 * them as well and leaves it to every integration to recognise repeated values. Here the
 * plugins decode every packet they get, so a carried-over button event or measurement would be
 * decoded again, and the deduplication across gateways (DeviceRegistry, fingerprint of exactly
 * this data) would no longer recognise the same packet from two gateways.
 */
export class AdvertisementMerger {
	/**
	 * @param maxAgeMs How long a device is remembered after its last packet
	 * @param maxDevices Most devices remembered at the same time
	 */
	public constructor(
		private readonly maxAgeMs: number = DEFAULT_MAX_AGE_MS,
		private readonly maxDevices: number = DEFAULT_MAX_DEVICES,
	) {}

	/** By MAC address, least recently seen first */
	private readonly devices = new Map<string, DeviceDescription>();

	/**
	 * Remembers what the packet describes and returns it with what earlier packets described.
	 * The given peripheral is not changed.
	 *
	 * @param peripheral A received packet
	 * @param now Current time in ms
	 */
	public merge(
		peripheral: PeripheralInfo,
		now: number = Date.now(),
	): PeripheralInfo {
		const { address, advertisement } = peripheral;
		let known = this.devices.get(address);
		if (known && now - known.lastSeen > this.maxAgeMs) {
			known = undefined;
		}

		const own = advertisement.serviceUuids ?? [];
		const serviceUuids = [...own];
		for (const uuid of known?.serviceUuids ?? []) {
			if (serviceUuids.length >= MAX_SERVICE_UUIDS) {
				break;
			}
			if (!serviceUuids.includes(uuid)) {
				serviceUuids.push(uuid);
			}
		}
		const description: DeviceDescription = {
			localName: longer(advertisement.localName, known?.localName),
			txPowerLevel: advertisement.txPowerLevel ?? known?.txPowerLevel,
			serviceUuids: serviceUuids.slice(0, MAX_SERVICE_UUIDS),
			lastSeen: now,
		};
		// Re-insert, so the least recently seen device is the first one
		this.devices.delete(address);
		this.devices.set(address, description);
		this.prune(now);

		const filled: Partial<AdvertisementData> = {};
		if (description.localName !== advertisement.localName) {
			filled.localName = description.localName;
		}
		if (
			advertisement.txPowerLevel === undefined &&
			description.txPowerLevel !== undefined
		) {
			filled.txPowerLevel = description.txPowerLevel;
		}
		if (description.serviceUuids.length > own.length) {
			filled.serviceUuids = description.serviceUuids;
		}
		if (Object.keys(filled).length === 0) {
			return peripheral;
		}
		return {
			...peripheral,
			advertisement: { ...advertisement, ...filled },
		};
	}

	/**
	 * Forgets the devices that were not seen for too long, and the oldest ones beyond the limit
	 *
	 * @param now Current time in ms
	 */
	private prune(now: number): void {
		for (const [address, device] of this.devices) {
			if (
				this.devices.size <= this.maxDevices &&
				now - device.lastSeen <= this.maxAgeMs
			) {
				// The rest was seen more recently
				break;
			}
			this.devices.delete(address);
		}
	}
}

/**
 * The longer of two names, the first one if both are equally long, as Home Assistant chooses
 *
 * @param received The name in the received packet
 * @param known The name remembered from earlier packets
 */
function longer(
	received: string | undefined,
	known: string | undefined,
): string | undefined {
	if (!received) {
		return known || received;
	}
	return known && known.length > received.length ? known : received;
}
