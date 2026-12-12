import type { AdapterInstance } from "@iobroker/adapter-core";
import {
	DeviceManagement,
	type ActionContext,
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
import {
	isPresenceRule,
	type DevicePresence,
	type PresenceRule,
} from "../lib/device-presence";

type DeviceObject = ioBroker.DeviceObject;
const presenceTitle = { en: "Presence tracking", de: "Anwesenheitserkennung" };
const presenceForm: JsonFormSchema = {
	type: "panel",
	items: {
		enabled: {
			type: "checkbox",
			label: presenceTitle,
			help: {
				en: "The presence state is created when the device is recorded.",
				de: "Der Anwesenheitszustand wird angelegt, sobald das Gerät erfasst ist.",
			},
			xs: 12,
		},
		packets: {
			type: "number",
			label: {
				en: "Packets to confirm presence",
				de: "Pakete zur Anwesenheitserkennung",
			},
			min: 1,
			max: 20,
			step: 1,
			disabled: "!data.enabled",
			xs: 12,
		},
		absenceSeconds: {
			type: "number",
			label: {
				en: "Full score decay time [s]",
				de: "Abbauzeit bei vollem Punktestand [s]",
			},
			min: 1,
			max: 86400,
			step: 1,
			disabled: "!data.enabled",
			xs: 12,
		},
	},
};

/** Use the native Device Manager protocol for the Devices tab's separate inventory. */
export class BluetoothDeviceManager extends DeviceManagement {
	/**
	 * Registers the Device Manager message listener for BLE peripheral cards.
	 *
	 * @param adapter The running BLE adapter.
	 * @param registry Its recent Bluetooth receptions.
	 * @param gateways The live gateway registry.
	 * @param presence The per-device presence rules.
	 */
	public constructor(
		adapter: AdapterInstance,
		private readonly registry: DeviceRegistry,
		private readonly gateways: GatewayRegistry,
		private readonly presence: DevicePresence,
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
		for (const address of this.presence.addresses()) {
			if (!cards.has(address)) {
				cards.set(address, this.card(address));
			}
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
				: rssi != null
					? { en: "Discovered", de: "Entdeckt" }
					: { en: "Configured", de: "Konfiguriert" },
			connectionType: "bluetooth",
			status: {
				rssi: object ? { stateId: `${object._id}.rssi` } : rssi,
			},
			hasDetails: true,
			actions: [
				{
					id: "presence",
					icon: "settings",
					description: presenceTitle,
					handler: async (_, context) => ({
						refresh: (await this.editPresence(address, context))
							? "all"
							: "none",
					}),
				},
			],
		};
	}

	private async editPresence(
		address: string,
		context: ActionContext,
	): Promise<boolean> {
		const current = this.presence.getRule(address);
		const form = await context.showForm(presenceForm, {
			title: presenceTitle,
			data: {
				enabled: current != null,
				packets: current?.packets ?? 3,
				absenceSeconds: current?.absenceSeconds ?? 60,
			},
		});
		if (!form) {
			return false;
		}
		let rule: PresenceRule | undefined;
		if (form.enabled !== false) {
			rule = {
				packets: form.packets,
				absenceSeconds: form.absenceSeconds,
			};
			if (form.enabled !== true || !isPresenceRule(rule)) {
				await context.showMessage({
					en: "Enter a whole number from 1 to 20 for packets and 1 to 86400 for seconds.",
					de: "Gib ganze Zahlen von 1 bis 20 für Pakete und von 1 bis 86400 für Sekunden ein.",
				});
				return false;
			}
		}
		try {
			await this.presence.save(address, rule);
			return true;
		} catch (error) {
			this.adapter.log.warn(
				`Could not save presence settings for ${address}: ${String(error)}`,
			);
			await context.showMessage({
				en: "Could not save the presence settings.",
				de: "Die Anwesenheitseinstellungen konnten nicht gespeichert werden.",
			});
			return false;
		}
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
		const lastSeen = reception?.gateways.length
			? Math.max(...reception.gateways.map(({ lastSeen }) => lastSeen))
			: await this.getRecordedLastSeen(address);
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

	private async getRecordedLastSeen(address: string): Promise<number> {
		const signal = await this.adapter.getStateAsync(`${address}.rssi`);
		if (typeof signal?.val === "number" && signal.val !== 0) {
			return signal.ts;
		}
		const lastSeen = (
			await this.adapter.getStateAsync(`${address}.lastSeen`)
		)?.val;
		return typeof lastSeen === "number" && Number.isFinite(lastSeen)
			? lastSeen
			: 0;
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
