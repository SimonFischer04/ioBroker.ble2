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
 * the scan response, the measurements only into the advertisement. A Bluetooth proxy delivers
 * both as separate packets, so without this the packets with the measurements never carry the
 * name. Only the fields that describe the device are filled in; service and manufacturer data
 * stay exactly as received, so an old measurement is never delivered again.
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
			localName: advertisement.localName ?? known?.localName,
			txPowerLevel: advertisement.txPowerLevel ?? known?.txPowerLevel,
			serviceUuids: serviceUuids.slice(0, MAX_SERVICE_UUIDS),
			lastSeen: now,
		};
		// Re-insert, so the least recently seen device is the first one
		this.devices.delete(address);
		this.devices.set(address, description);
		this.prune(now);

		const filled: Partial<AdvertisementData> = {};
		if (
			advertisement.localName === undefined &&
			description.localName !== undefined
		) {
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
