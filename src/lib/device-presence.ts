import type { AdapterInstance } from "@iobroker/adapter-core";
import { normalizeAddress } from "./advertisement";

const SETTINGS_ID = "options.presenceSettings";

/** Packet threshold and score decay time for one Bluetooth device. */
export interface PresenceRule {
	packets: number;
	absenceSeconds: number;
}

interface PresenceSettings extends PresenceRule {
	address: string;
}

interface TrackedDevice {
	rule: PresenceRule;
	decayInterval: number;
	deviceId?: string;
	lastPacket: number;
	score: number;
	present: boolean;
	disabling?: boolean;
	published?: boolean;
	requested?: boolean;
	revision: number;
	timer?: ioBroker.Timeout;
	pending: Promise<void>;
}

/**
 * Validates the presence tracking thresholds.
 *
 * @param rule Packet count and decay duration supplied by a device setting.
 * @param rule.packets Required number of packets.
 * @param rule.absenceSeconds Time for a full score to decay.
 */
export function isPresenceRule(rule: {
	packets: unknown;
	absenceSeconds: unknown;
}): rule is PresenceRule {
	const { packets, absenceSeconds } = rule;
	return (
		typeof packets === "number" &&
		Number.isInteger(packets) &&
		packets >= 1 &&
		packets <= 20 &&
		typeof absenceSeconds === "number" &&
		Number.isInteger(absenceSeconds) &&
		absenceSeconds >= 1 &&
		absenceSeconds <= 86400
	);
}

/** Tracks per-device presence from a bounded score that decays between packets. */
export class DevicePresence {
	private readonly devices = new Map<string, TrackedDevice>();
	private saving = Promise.resolve();
	private stopped = false;

	/**
	 * Loads the Device Manager settings and imports legacy rules on first startup.
	 *
	 * @param adapter The running BLE adapter.
	 * @param legacy Rules from the former instance settings table.
	 * @param write Creates or updates the presence state for a recorded device.
	 */
	public static async load(
		adapter: AdapterInstance,
		legacy: readonly PresenceSettings[] | undefined,
		write: (deviceId: string, present: boolean) => Promise<void>,
	): Promise<DevicePresence> {
		const stored = await adapter.getObjectAsync(SETTINGS_ID);
		const settings = stored ? stored.native.rules : legacy;
		const presence = new DevicePresence(
			adapter,
			Array.isArray(settings) ? settings : [],
			write,
		);
		if (presence.devices.size) {
			if (!stored) {
				try {
					await presence.persist(presence.getSettings());
				} catch (error) {
					adapter.log.warn(
						`Could not import legacy presence settings: ${String(error)}`,
					);
				}
			}
			try {
				const objects = await adapter.getAdapterObjectsAsync();
				const prefix = `${adapter.namespace}.`;
				for (const [id, object] of Object.entries(objects)) {
					if (object.type === "device" && id.startsWith(prefix)) {
						presence.restore(id.slice(prefix.length));
					}
				}
			} catch (error) {
				adapter.log.warn(
					`Could not restore presence states: ${String(error)}`,
				);
			}
		}
		return presence;
	}

	/**
	 * @param adapter Adapter database, timer and logging methods.
	 * @param settings Configured Bluetooth devices and their thresholds.
	 * @param write Creates or updates the presence state for a recorded device.
	 */
	constructor(
		private readonly adapter: Pick<
			ioBroker.Adapter,
			| "getObjectAsync"
			| "setObjectAsync"
			| "setTimeout"
			| "clearTimeout"
			| "log"
		>,
		settings: readonly PresenceSettings[],
		private readonly write: (
			deviceId: string,
			present: boolean,
		) => Promise<void>,
	) {
		for (const row of settings) {
			const address = normalizeAddress(row?.address);
			if (address && isPresenceRule(row)) {
				const { packets, absenceSeconds } = row;
				void this.configure(address, { packets, absenceSeconds });
			}
		}
	}

	/** Lists devices with their own saved presence rule. */
	public addresses(): IterableIterator<string> {
		return this.devices.keys();
	}

	/** @param address Normalized Bluetooth address. */
	public getRule(address: string): Readonly<PresenceRule> | undefined {
		return this.devices.get(address)?.rule;
	}

	/**
	 * Save independently of the instance form and apply only the changed rule.
	 *
	 * @param address Normalized Bluetooth address.
	 * @param rule Updated thresholds, or undefined to disable tracking.
	 */
	public async save(address: string, rule?: PresenceRule): Promise<void> {
		const save = this.saving.then(async () => {
			const device = this.devices.get(address);
			const previous = device?.rule;
			if (
				previous?.packets === rule?.packets &&
				previous?.absenceSeconds === rule?.absenceSeconds
			) {
				return;
			}
			const rules = this.getSettings().filter(
				(setting) => setting.address !== address,
			);
			if (!rule) {
				if (device) {
					await this.disable(address, device, rules);
				}
				return;
			}
			rules.push({ address, ...rule });
			const object = await this.adapter.getObjectAsync(address);
			await this.persist(rules);
			if (!this.stopped) {
				await this.configure(
					address,
					rule,
					object?.type === "device" ? address : undefined,
				);
			}
		});
		this.saving = save.catch(() => undefined);
		await save;
	}

	private async disable(
		address: string,
		device: TrackedDevice,
		rules: PresenceSettings[],
	): Promise<void> {
		device.disabling = true;
		try {
			// Finish any in-flight writes before clearing the state. Keep the
			// previous rule in storage until the clear has succeeded.
			await device.pending;
			if (this.stopped) {
				throw new Error("Presence tracking has stopped");
			}
			const deviceId =
				device.deviceId ??
				((await this.adapter.getObjectAsync(`${address}.present`))
					?.type === "state"
					? address
					: undefined);
			if (deviceId !== undefined) {
				const revision = device.revision;
				await this.write(deviceId, false);
				if (device.revision === revision) {
					device.published = false;
					device.requested = false;
				}
			}
			await this.persist(rules);
			this.reset(device);
			this.devices.delete(address);
		} catch (error) {
			device.disabling = false;
			this.publish(device);
			throw error;
		}
	}

	private getSettings(): PresenceSettings[] {
		return [...this.devices].map(([address, { rule }]) => ({
			address,
			...rule,
		}));
	}

	private async persist(rules: PresenceSettings[]): Promise<void> {
		await this.adapter.setObjectAsync(SETTINGS_ID, {
			type: "channel",
			common: { name: "Presence settings" },
			native: { rules },
		});
	}

	private configure(
		address: string,
		rule: PresenceRule,
		recordedId?: string,
	): Promise<void> {
		const previous = this.devices.get(address);
		const deviceId = previous?.deviceId ?? recordedId;
		if (previous) {
			this.reset(previous);
		}
		const device = previous ?? {
			lastPacket: 0,
			score: 0,
			present: false,
			revision: 0,
			pending: Promise.resolve(),
		};
		const configured = Object.assign(device, {
			rule,
			deviceId,
			decayInterval: Math.ceil(
				(rule.absenceSeconds * 1000) / rule.packets,
			),
		});
		this.devices.set(address, configured);
		this.publish(configured);
		return configured.pending;
	}

	/** @param deviceId Address of a device recorded in this instance. */
	public restore(deviceId: string): void {
		const device = this.devices.get(normalizeAddress(deviceId) ?? "");
		if (!this.stopped && device && device.deviceId == undefined) {
			device.deviceId = deviceId;
			this.publish(device);
		}
	}

	/** @param deviceId Address of the device that sent the advertisement. */
	public observe(deviceId: string): void {
		const device = this.devices.get(normalizeAddress(deviceId) ?? "");
		if (this.stopped || !device || device.disabling) {
			return;
		}
		device.deviceId = deviceId;
		const now = Date.now();
		const elapsed = Math.max(0, now - device.lastPacket);
		const remaining = Math.max(
			0,
			device.score - Math.floor(elapsed / device.decayInterval),
		);
		device.score = Math.min(device.rule.packets, remaining + 1);
		device.lastPacket = now;
		device.present =
			device.score >= device.rule.packets ||
			(device.present && remaining > 0);
		if (device.present) {
			device.timer ??= this.adapter.setTimeout(
				() => this.check(device),
				device.score * device.decayInterval,
			);
		} else if (device.timer != null) {
			this.adapter.clearTimeout(device.timer);
			device.timer = undefined;
		}
		this.publish(device);
	}

	/** @param deviceId Recorded address whose device or presence state was removed. */
	public remove(deviceId: string): void {
		const device = this.devices.get(normalizeAddress(deviceId) ?? "");
		if (device?.deviceId === deviceId) {
			this.reset(device);
		}
	}

	/** Cancels presence checks on adapter unload. */
	public stop(): void {
		this.stopped = true;
		for (const device of this.devices.values()) {
			this.reset(device);
		}
	}

	private reset(device: TrackedDevice): void {
		if (device.timer != null) {
			this.adapter.clearTimeout(device.timer);
		}
		device.timer = undefined;
		device.deviceId = undefined;
		device.score = 0;
		device.present = false;
		device.published = undefined;
		device.requested = undefined;
		device.revision++;
	}

	private check(device: TrackedDevice): void {
		device.timer = undefined;
		const remaining =
			device.lastPacket +
			device.score * device.decayInterval -
			Date.now();
		if (remaining > 0 && device.present) {
			device.timer = this.adapter.setTimeout(
				() => this.check(device),
				remaining,
			);
		} else {
			device.score = 0;
			device.present = false;
			this.publish(device);
		}
	}

	private publish(device: TrackedDevice): void {
		const { deviceId, present, revision } = device;
		if (
			device.disabling ||
			deviceId == undefined ||
			device.requested === present
		) {
			return;
		}
		device.requested = present;
		device.pending = device.pending
			.then(async () => {
				if (
					device.revision === revision &&
					device.published !== present
				) {
					await this.write(deviceId, present);
					if (device.revision === revision) {
						device.published = present;
					}
				}
			})
			.catch((error: unknown) => {
				if (
					device.revision === revision &&
					device.requested === present
				) {
					device.requested = undefined;
				}
				this.adapter.log.warn(
					`Could not update presence for ${deviceId}: ${String(error)}`,
				);
			});
	}
}
