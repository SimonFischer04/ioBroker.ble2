import type { AdapterInstance } from "@iobroker/adapter-core";
import {
	DeviceManagement,
	type DeviceDetails,
	type DeviceInfo,
	type DeviceLoadContext,
	type InstanceDetails,
	type JsonFormSchema,
} from "@iobroker/dm-utils";
import type { DeviceRegistry } from "../devices/device-registry";
import type { GatewayRegistry } from "../gateways/gateway-registry";
import { normalizeAddress } from "../lib/advertisement";
import { getBluetoothTopology } from "../lib/bluetooth-topology";
import {
	BLUETOOTH_DEVICES_PREFIX,
	DEVICE_MANAGER_PREFIX,
	bluetoothDevicesCommand,
} from "../lib/device-manager-commands";

type DeviceObject = ioBroker.DeviceObject;

/** Use the native Device Manager protocol for the Devices tab's separate inventory. */
export class BluetoothDeviceManager extends DeviceManagement {
	/**
	 * Registers the Device Manager message listener for BLE peripheral cards.
	 *
	 * @param adapter The running BLE adapter.
	 * @param registry Its recent Bluetooth receptions.
	 * @param gateways The live gateway registry.
	 */
	public constructor(
		adapter: AdapterInstance,
		private readonly registry: DeviceRegistry,
		private readonly gateways: GatewayRegistry,
	) {
		super(scopedAdapter(adapter));
	}

	protected override getInstanceInfo(): InstanceDetails {
		return {
			apiVersion: "v3",
			identifierLabel: {
				en: "Bluetooth address",
				de: "Bluetooth-Adresse",
			},
		};
	}

	protected override async loadDevices(
		context: DeviceLoadContext<string>,
	): Promise<void> {
		const prefix = `${this.adapter.namespace}.`;
		const cards = new Map<string, DeviceInfo<string>>();
		for (const { address, name, gateways } of this.registry.getDevices()) {
			const rssi = gateways[0]?.rssi;
			cards.set(address, this.card(address, name, undefined, rssi));
		}
		try {
			const { rows } = await this.adapter.getObjectViewAsync(
				"system",
				"device",
				{
					startkey: prefix,
					endkey: `${prefix}\u9999`,
				},
			);
			for (const { id, value } of rows) {
				const address =
					normalizeAddress(value.native.address) ??
					normalizeAddress(id.slice(prefix.length));
				if (address) {
					cards.set(address, this.card(address, undefined, value));
				}
			}
		} catch (error) {
			this.adapter.log.warn(
				`Could not load stored Bluetooth devices: ${String(error)}`,
			);
		}
		context.setTotalDevices(cards.size);
		for (const card of cards.values()) {
			context.addDevice(card);
		}
	}

	private card(
		address: string,
		name?: string,
		object?: DeviceObject,
		rssi?: number,
	): DeviceInfo<string> {
		return {
			id: address,
			identifier: address,
			name: object?.common.name ?? (name?.trim() || address),
			model: object
				? { en: "Recorded", de: "Erfasst" }
				: { en: "Discovered", de: "Entdeckt" },
			connectionType: "bluetooth",
			status: {
				rssi: object ? { stateId: `${object._id}.rssi` } : rssi,
			},
			hasDetails: true,
		};
	}

	protected override async getDeviceDetails(
		id: string,
	): Promise<DeviceDetails<string> | null> {
		const address = normalizeAddress(id);
		if (!address) {
			return null;
		}
		const { bridges, devices } = getBluetoothTopology(
			this.adapter.config,
			this.gateways,
			this.registry,
		);
		const reception = devices.find((device) => device.address === address);
		const signal = await this.adapter.getStateAsync(`${address}.rssi`);
		const lastSeen = Math.max(
			signal?.ts ?? 0,
			...(reception?.gateways.map(({ lastSeen }) => lastSeen) ?? []),
		);
		const endpoints = new Map(
			bridges.map(({ id, endpoint }) => [id, endpoint]),
		);
		const receivedBy = reception?.gateways
			.map(
				({ id, rssi, lastSeen }) =>
					`${endpoints.get(id) ?? id} · ${rssi} dBm · ${new Date(lastSeen).toISOString()}`,
			)
			.join("\n");
		const schema: JsonFormSchema = {
			type: "panel",
			items: {
				address: {
					type: "staticInfo",
					label: { en: "Bluetooth address", de: "Bluetooth-Adresse" },
					data: address,
					xs: 12,
				},
				lastSeen: {
					type: "staticInfo",
					label: { en: "Last seen", de: "Zuletzt gesehen" },
					data: lastSeen ? new Date(lastSeen).toISOString() : "—",
					xs: 12,
				},
				receivedBy: {
					type: "staticInfo",
					label: { en: "Received by", de: "Empfangen von" },
					data: receivedBy || "—",
					style: { whiteSpace: "pre-line" },
					xs: 12,
				},
			},
		};
		return { id: address, schema };
	}
}

/**
 * Lets a second instance of dm-utils handle its own requests and callbacks.
 *
 * @param adapter The adapter receiving ioBroker messages.
 */
function scopedAdapter(adapter: AdapterInstance): AdapterInstance {
	return new Proxy(adapter, {
		get(target, property) {
			if (property === "on") {
				return (
					event: "message",
					listener: (message: ioBroker.Message) => void,
				) =>
					target.on(event, (message: ioBroker.Message) => {
						if (
							message.command.startsWith(BLUETOOTH_DEVICES_PREFIX)
						) {
							listener({
								...message,
								command:
									DEVICE_MANAGER_PREFIX +
									message.command.slice(
										BLUETOOTH_DEVICES_PREFIX.length,
									),
							});
						}
					});
			}
			if (property === "sendTo") {
				return (
					instance: string,
					command: string,
					response: unknown,
					callback: ioBroker.Message["callback"],
				) =>
					target.sendTo(
						instance,
						bluetoothDevicesCommand(command),
						response,
						callback,
					);
			}
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}
