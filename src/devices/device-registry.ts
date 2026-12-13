import type { PeripheralInfo } from "../lib/advertisement";
import type { DeviceInfo } from "../lib/gateway-protocol";

/** Time limits of the DeviceRegistry, all in ms */
export interface DeviceRegistryOptions {
	/**
	 * The same packet within this time is decoded only once, whether several gateways deliver it
	 * or the device repeats it
	 */
	dedupeWindowMs: number;
	/** How long the RSSI a gateway measured is considered when determining the best one */
	rssiMaxAgeMs: number;
	/** Devices that were not received for this long are forgotten */
	deviceMaxAgeMs: number;
}

const defaultOptions: DeviceRegistryOptions = {
	dedupeWindowMs: 1000,
	rssiMaxAgeMs: 30000,
	deviceMaxAgeMs: 10 * 60000,
};

interface GatewayReception {
	rssi: number;
	lastSeen: number;
}

interface DeviceEntry {
	address: string;
	name?: string;
	gateways: Map<string, GatewayReception>;
	lastSeen: number;
	/** The address type the device last reported, if it was known */
	addressType?: "public" | "random";
	/** The payloads passed on to the decoders within the dedupe window, oldest first */
	processed: ProcessedPacket[];
}

interface ProcessedPacket {
	fingerprint: string;
	at: number;
}

/** Most packets per device remembered for the deduplication */
const MAX_PROCESSED_PACKETS = 16;

/** How to treat a received advertisement, see DeviceRegistry.observe() */
export interface Observation {
	/** Whether another gateway already delivered this packet, so it must not be decoded again */
	duplicate: boolean;
	/** The strongest signal any gateway recently measured for this device */
	bestRssi: number;
	/** The gateway that measured it */
	bestGateway: string;
}

/** The gateway ID used for advertisements that do not say where they come from */
const UNKNOWN_GATEWAY = "unknown";

/**
 * Remembers which gateways receive which devices and how well.
 * This is what makes several receivers behave like one: the same packet is decoded once
 * and the signal strength of a device is the one of the gateway that receives it best.
 */
export class DeviceRegistry {
	/** @param options Overrides the default time limits */
	public constructor(options: Partial<DeviceRegistryOptions> = {}) {
		this.options = { ...defaultOptions, ...options };
	}

	private readonly options: DeviceRegistryOptions;
	private readonly devices = new Map<string, DeviceEntry>();
	private lastPrune = 0;

	/**
	 * Records that a gateway received the device, whether its advertisement is decoded or not.
	 * Connections need to know every device in range.
	 *
	 * @param peripheral The received advertisement
	 * @param now Current time in ms
	 */
	public track(peripheral: PeripheralInfo, now: number = Date.now()): void {
		const gatewayId = peripheral.gatewayId ?? UNKNOWN_GATEWAY;

		let device = this.devices.get(peripheral.address);
		if (!device) {
			device = {
				address: peripheral.address,
				gateways: new Map(),
				lastSeen: now,
				processed: [],
			};
			this.devices.set(peripheral.address, device);
		}
		device.lastSeen = now;
		if (peripheral.advertisement?.localName) {
			device.name = peripheral.advertisement.localName;
		}
		if (
			peripheral.addressType === "public" ||
			peripheral.addressType === "random"
		) {
			device.addressType = peripheral.addressType;
		}
		device.gateways.set(gatewayId, {
			rssi: peripheral.rssi,
			lastSeen: now,
		});

		if (now - this.lastPrune > 60000) {
			this.prune(now);
		}
	}

	/**
	 * Records a received advertisement and tells how to treat it
	 *
	 * @param peripheral The received advertisement
	 * @param now Current time in ms
	 */
	public observe(
		peripheral: PeripheralInfo,
		now: number = Date.now(),
	): Observation {
		const gatewayId = peripheral.gatewayId ?? UNKNOWN_GATEWAY;
		// Normally tracked already when it was received, see main.ts
		let device = this.devices.get(peripheral.address);
		if (!device) {
			this.track(peripheral, now);
			device = this.devices.get(peripheral.address)!;
		}

		// A packet is a duplicate when the same payload was handled within the window, no matter
		// which source delivered it: a copy from another gateway, or a repeat the device sends of
		// the same packet. Devices without a packet counter that keep sending unchanged values are
		// handled at most once per window. The plugins skip repeats by their own counters on top
		// (e.g. the BTHome packet ID).
		// Several packets are remembered: gateway A may deliver P1 and P2 before gateway B
		// delivers the same pair.
		const fingerprint = getFingerprint(peripheral);
		// Oldest first: drop what left the window, without a new array per advertisement
		while (
			device.processed.length > 0 &&
			now - device.processed[0].at >= this.options.dedupeWindowMs
		) {
			device.processed.shift();
		}
		const duplicate = device.processed.some(
			(p) => p.fingerprint === fingerprint,
		);
		if (!duplicate) {
			device.processed.push({ fingerprint, at: now });
			if (device.processed.length > MAX_PROCESSED_PACKETS) {
				device.processed.shift();
			}
		}

		let bestRssi = peripheral.rssi;
		let bestGateway = gatewayId;
		for (const [id, reception] of device.gateways) {
			if (
				now - reception.lastSeen <= this.options.rssiMaxAgeMs &&
				reception.rssi > bestRssi
			) {
				bestRssi = reception.rssi;
				bestGateway = id;
			}
		}

		return { duplicate, bestRssi, bestGateway };
	}

	/**
	 * The gateways that received the device within rssiMaxAgeMs, strongest signal first
	 *
	 * @param address MAC address of the device
	 * @param now Current time in ms
	 */
	public getReceivers(
		address: string,
		now: number = Date.now(),
	): { gatewayId: string; rssi: number }[] {
		const device = this.devices.get(address);
		if (!device) {
			return [];
		}
		return [...device.gateways]
			.filter(
				([, reception]) =>
					now - reception.lastSeen <= this.options.rssiMaxAgeMs,
			)
			.map(([gatewayId, { rssi }]) => ({ gatewayId, rssi }))
			.sort((a, b) => b.rssi - a.rssi);
	}

	/**
	 * The newest signal a gateway measured for the device, however old
	 *
	 * @param address MAC address of the device
	 * @param gatewayId Full ID of the gateway
	 * @param now Current time in ms
	 */
	public getReception(
		address: string,
		gatewayId: string,
		now: number = Date.now(),
	): { rssi: number; ageMs: number } | undefined {
		const reception = this.devices.get(address)?.gateways.get(gatewayId);
		return (
			reception && {
				rssi: reception.rssi,
				ageMs: now - reception.lastSeen,
			}
		);
	}

	/**
	 * The address type the device reported. "public" if it is unknown.
	 *
	 * @param address MAC address of the device
	 */
	public getAddressType(address: string): "public" | "random" {
		return this.devices.get(address)?.addressType ?? "public";
	}

	/**
	 * Lists the devices that were recently received
	 *
	 * @param now Current time in ms
	 */
	public getDevices(now: number = Date.now()): DeviceInfo[] {
		this.prune(now);
		return [...this.devices.values()].map((device) => ({
			address: device.address,
			name: device.name,
			gateways: [...device.gateways]
				.map(([id, { rssi, lastSeen }]) => ({ id, rssi, lastSeen }))
				.sort((a, b) => b.rssi - a.rssi),
		}));
	}

	/**
	 * Forgets the devices and receptions that are too old
	 *
	 * @param now Current time in ms
	 */
	public prune(now: number = Date.now()): void {
		this.lastPrune = now;
		for (const [address, device] of this.devices) {
			if (now - device.lastSeen > this.options.deviceMaxAgeMs) {
				this.devices.delete(address);
				continue;
			}
			for (const [id, reception] of device.gateways) {
				if (now - reception.lastSeen > this.options.deviceMaxAgeMs) {
					device.gateways.delete(id);
				}
			}
		}
	}
}

/**
 * Identifies the content of an advertisement, independent of who received it
 *
 * @param peripheral The received advertisement
 */
function getFingerprint(peripheral: PeripheralInfo): string {
	const { serviceData, manufacturerData, manufacturerDataBlocks } =
		peripheral.advertisement;
	const parts: string[] = [];
	for (const entry of serviceData ?? []) {
		parts.push(`${entry.uuid}=${entry.data.toString("hex")}`);
	}
	const blocks =
		manufacturerDataBlocks
			?.map((block) => block.toString("hex"))
			.join(",") ??
		manufacturerData?.toString("hex") ??
		"";
	parts.push(`m=${blocks}`);
	return parts.join("|");
}
