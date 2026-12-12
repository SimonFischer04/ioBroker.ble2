import type {
	ConnectionManager,
	GatewayCandidate,
} from "../../../connections/connection-manager";
import { PvvxCommandChannel } from "./command-channel";
import { type FirmwareCatalog, selectImage } from "./firmware-catalog";
import {
	checkPreconditions,
	MAX_RECEPTION_AGE_MS,
	MIN_RSSI,
	type PreconditionInput,
} from "./ota-checks";
import { transferImage } from "./ota-transfer";
import {
	encodeConfigRequest,
	formatVersion,
	parseConfigResponse,
} from "./protocol";
import { type Clock, PvvxProtocolError } from "./time-sync";
import { PvvxUpdateError } from "./update-error";
import { errorMessage } from "../../../lib/gateway-error";
import { describeError, writeStates } from "./states";

/** First check for new firmware after the start */
export const CHECK_START_DELAY_MS = 120000;
/** Interval of the daily check */
export const CHECK_INTERVAL_MS = 24 * 3600000;
/** Time limit of the update session, docs/spec-phase-4-pvvx-ota.md section 0, H4 */
export const OTA_SESSION_TIMEOUT_MS = 600000;
/** Wait after the end packet, H5 */
export const VERIFY_DELAY_MS = 15000;
/** Attempts to read the new version, H5 */
export const VERIFY_ATTEMPTS = 3;
/** Pause between the attempts, H5 */
export const VERIFY_RETRY_MS = 30000;
/** firmwareProgress is only written when it changed by at least this many percentage points */
export const PROGRESS_STEP = 1;
const VERIFY_SESSION_TIMEOUT_MS = 45000;

export const FIRMWARE_STATUS = [
	"idle",
	"queued",
	"checking",
	"transferring",
	"verifying",
	"done",
	"failed",
] as const;
export type FirmwareStatus = (typeof FIRMWARE_STATUS)[number];
const BUSY_STATUS: unknown[] = [
	"queued",
	"checking",
	"transferring",
	"verifying",
];

/** The objects of a device below <mac>.pvvx */
const DEVICE_STATES: Record<string, ioBroker.StateCommon> = {
	firmwareAvailable: {
		name: "Newer firmware that can be installed",
		type: "string",
		role: "text",
		read: true,
		write: false,
	},
	firmwareUpdate: {
		name: "Install the newer firmware",
		type: "boolean",
		role: "button",
		read: false,
		write: true,
	},
	firmwareProgress: {
		name: "Progress of the firmware update",
		type: "number",
		role: "value",
		unit: "%",
		min: 0,
		max: 100,
		read: true,
		write: false,
	},
	firmwareStatus: {
		name: "Status of the firmware update",
		type: "string",
		role: "text",
		read: true,
		write: false,
		states: Object.fromEntries(FIRMWARE_STATUS.map((s) => [s, s])),
	},
	firmwareError: {
		name: "Last error of the firmware update",
		type: "string",
		role: "text",
		read: true,
		write: false,
	},
};

/** The objects of the instance below pvvx */
const INSTANCE_STATES: Record<string, ioBroker.StateCommon> = {
	checkFirmware: {
		name: "Check for new firmware now",
		type: "boolean",
		role: "button",
		read: false,
		write: true,
	},
	updateAll: {
		name: "Install the newer firmware on all devices",
		type: "boolean",
		role: "button",
		read: false,
		write: true,
	},
};

/**
 * Hides firmware objects from older installs in Admin while retaining their data.
 *
 * @param adapter The adapter that owns the pvvx objects.
 */
export async function hidePvvxFirmwareObjects(
	adapter: Pick<
		ioBroker.Adapter,
		"namespace" | "getAdapterObjectsAsync" | "extendObjectAsync"
	>,
): Promise<void> {
	const prefix = `${adapter.namespace}.`;
	const objects = await adapter.getAdapterObjectsAsync();
	for (const [id, object] of Object.entries(objects)) {
		if (!id.startsWith(prefix) || object.common.expert) {
			continue;
		}
		const relative = id.slice(prefix.length);
		const parts = relative.split(".");
		const instanceState =
			parts.length === 2 &&
			parts[0] === "pvvx" &&
			Object.hasOwn(INSTANCE_STATES, parts[1]);
		const deviceState =
			parts.length === 3 &&
			parts[1] === "pvvx" &&
			Object.hasOwn(DEVICE_STATES, parts[2]);
		if (
			(object.type === "channel" && relative === "pvvx") ||
			(object.type === "state" && (instanceState || deviceState))
		) {
			await adapter.extendObjectAsync(relative, {
				common: { expert: true },
			});
		}
	}
}

/** What the updater uses from the adapter, injected so tests can replace it */
export interface PvvxUpdaterContext {
	/** For the objects, states and log of the update */
	adapter: Pick<
		ioBroker.Adapter,
		| "namespace"
		| "log"
		| "setObjectNotExistsAsync"
		| "setStateAsync"
		| "getStateAsync"
	>;
	/** Chooses the gateway and opens the GATT sessions to the devices */
	connections: Pick<
		ConnectionManager,
		"withSession" | "candidates" | "reception"
	>;
	/** firmware.json and the images */
	catalog: FirmwareCatalog;
	/** Current time, e.g. for the age of the battery value */
	clock: Clock;
	/** Calls callback after ms, returns a handle for clearTimeout() */
	setTimeout(callback: () => void, ms: number): unknown;
	/** Cancels a timer started with setTimeout() */
	clearTimeout(timer: any): void;
	/** Calls callback every ms, returns a handle for clearInterval() */
	setInterval(callback: () => void, ms: number): unknown;
	/** Cancels a timer started with setInterval() */
	clearInterval(timer: any): void;
	/** Sets the clock of the device soon, PvvxDriver.requestSync() */
	requestTimeSync(address: string): void;
}

/** Settings of the firmware update from the adapter configuration */
export interface PvvxUpdaterOptions {
	/** Devices that may be updated, the pvvx devices of the time sync */
	addresses: string[];
	/** Setting pvvxFirmwareCheck */
	dailyCheck: boolean;
}

interface QueuedUpdate {
	address: string;
	finished: () => void;
}

/**
 * "5.9" -> 0x59, undefined for anything else
 *
 * @param value Content of the state firmwareVersion
 */
function parseVersion(value: unknown): number | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	const match = /^(\d+)\.(\d+)$/.exec(value);
	if (!match) {
		return undefined;
	}
	const major = Number(match[1]);
	const minor = Number(match[2]);
	if (major > 15 || minor > 15) {
		return undefined;
	}
	return (major << 4) | minor;
}

/** Installs newer pvvx firmware on the configured devices, one after the other */
export class PvvxUpdater {
	/**
	 * Prepares the updater; nothing happens until start() is called.
	 *
	 * @param ctx Adapter, connections, catalog, clock and timers
	 * @param options Devices and whether to check for new firmware daily
	 */
	public constructor(
		private readonly ctx: PvvxUpdaterContext,
		private readonly options: PvvxUpdaterOptions,
	) {}

	private readonly queue: QueuedUpdate[] = [];
	/** Queued and running updates */
	private readonly busy = new Set<string>();
	private running = false;
	private checking = false;
	private disposed = false;
	private readonly timers = new Set<unknown>();
	private interval: unknown;
	private readonly lastProgress = new Map<string, number>();

	/** Creates the objects, schedules the checks. Does nothing without addresses. */
	public async start(): Promise<void> {
		if (this.options.addresses.length === 0) {
			return;
		}
		const { adapter } = this.ctx;
		try {
			await adapter.setObjectNotExistsAsync("pvvx", {
				type: "channel",
				common: { name: "pvvx firmware" },
				native: {},
			});
			const states: [string, ioBroker.StateCommon][] = [
				...Object.entries(INSTANCE_STATES).map(
					([id, common]): [string, ioBroker.StateCommon] => [
						`pvvx.${id}`,
						common,
					],
				),
				...this.options.addresses.flatMap((address) =>
					Object.entries(DEVICE_STATES).map(
						([id, common]): [string, ioBroker.StateCommon] => [
							`${address}.pvvx.${id}`,
							common,
						],
					),
				),
			];
			await Promise.all(
				states.map(([id, common]) =>
					adapter.setObjectNotExistsAsync(id, {
						type: "state",
						common,
						native: {},
					}),
				),
			);
		} catch (e) {
			adapter.log.warn(
				`Could not create the pvvx firmware objects: ${errorMessage(e)}`,
			);
		}

		await Promise.all(
			this.options.addresses.map((address) => this.resetStatus(address)),
		);

		if (this.options.dailyCheck && !this.disposed) {
			const timer = this.ctx.setTimeout(() => {
				this.timers.delete(timer);
				void this.checkAll(false);
			}, CHECK_START_DELAY_MS);
			this.timers.add(timer);
			this.interval = this.ctx.setInterval(
				() => void this.checkAll(false),
				CHECK_INTERVAL_MS,
			);
		}
	}

	/**
	 * Resets the status of a device that the adapter stopped in the middle of an update
	 *
	 * @param address The device
	 */
	private async resetStatus(address: string): Promise<void> {
		const { adapter } = this.ctx;
		let status: ioBroker.State | null | undefined;
		try {
			status = await adapter.getStateAsync(
				`${address}.pvvx.firmwareStatus`,
			);
		} catch {
			status = undefined;
		}
		if (status?.val == undefined) {
			await this.setStates(address, {
				firmwareStatus: "idle",
				firmwareProgress: 0,
			});
		} else if (BUSY_STATUS.includes(status.val)) {
			// The adapter stopped in the middle of an update
			await this.setStates(address, {
				firmwareStatus: "idle",
				firmwareProgress: 0,
				firmwareError:
					"NOT_CONNECTED: The adapter was restarted during the update",
			});
		}
	}

	/**
	 * Updates firmwareAvailable of all devices, without connecting to them. Public for tests.
	 *
	 * @param refresh Load firmware.json even if the cached copy is recent
	 */
	public async checkAll(refresh: boolean): Promise<void> {
		if (this.checking || this.disposed) {
			return;
		}
		this.checking = true;
		const { adapter, catalog } = this.ctx;
		try {
			let index;
			try {
				index = await catalog.getIndex(refresh);
			} catch (e) {
				adapter.log.warn(
					`Could not load the pvvx firmware list: ${errorMessage(e)}`,
				);
				return;
			}
			for (const address of this.options.addresses) {
				if (this.disposed) {
					return;
				}
				try {
					const hardwareId = (
						await adapter.getStateAsync(
							`${address}.pvvx.hardwareId`,
						)
					)?.val;
					const version = parseVersion(
						(
							await adapter.getStateAsync(
								`${address}.pvvx.firmwareVersion`,
							)
						)?.val,
					);
					if (
						typeof hardwareId !== "number" ||
						version === undefined
					) {
						continue;
					}
					const selection = selectImage(index, hardwareId, version);
					await this.setStates(address, {
						firmwareAvailable:
							"path" in selection
								? formatVersion(selection.version)
								: "",
					});
				} catch (e) {
					adapter.log.warn(
						`Could not check the firmware of ${address}: ${errorMessage(e)}`,
					);
				}
			}
		} finally {
			this.checking = false;
		}
	}

	/**
	 * Whether an update of the device is queued or running
	 *
	 * @param address MAC address of the device
	 */
	public isBusy(address: string): boolean {
		return this.busy.has(address);
	}

	/**
	 * Queues the update of a device. Resolves when it is finished (done or failed). Public for tests.
	 *
	 * @param address MAC address of the device
	 */
	public update(address: string): Promise<void> {
		if (this.disposed || !this.options.addresses.includes(address)) {
			return Promise.resolve();
		}
		if (this.busy.has(address)) {
			this.ctx.adapter.log.info(
				`The firmware update of ${address} is already queued`,
			);
			return Promise.resolve();
		}
		this.busy.add(address);
		return new Promise<void>((finished) => {
			this.queue.push({ address, finished });
			this.lastProgress.set(address, 0);
			void this.setStates(address, {
				firmwareStatus: "queued",
				firmwareProgress: 0,
			}).then(() => this.pump());
		});
	}

	/** Starts the next update, if none is running */
	private async pump(): Promise<void> {
		if (this.running || this.disposed) {
			return;
		}
		const next = this.queue.shift();
		if (!next) {
			return;
		}
		this.running = true;
		let updated = false;
		try {
			updated = await this.run(next.address);
		} finally {
			this.running = false;
			this.busy.delete(next.address);
		}
		// The clock may be wrong after the restart. Only now: the time sync skips busy devices.
		if (updated && !this.disposed) {
			this.ctx.requestTimeSync(next.address);
		}
		next.finished();
		void this.pump();
	}

	/**
	 * Checks, downloads and transfers the image for one device, then verifies the new version
	 *
	 * @param address MAC address of the device
	 * @returns Whether the device runs the new firmware now
	 */
	private async run(address: string): Promise<boolean> {
		const { ctx } = this;
		try {
			await this.setStates(address, { firmwareStatus: "checking" });
			/** Reads the battery again and checks it together with the gateway */
			const check = async (
				gateway: PreconditionInput["bestGateway"],
			): Promise<void> => {
				let battery: ioBroker.State | null | undefined;
				try {
					battery = await ctx.adapter.getStateAsync(
						`${address}.battery`,
					);
				} catch {
					battery = undefined;
				}
				checkPreconditions({
					address,
					now: ctx.clock.now(),
					battery,
					bestGateway: gateway,
				});
			};
			const updateGateways = (): GatewayCandidate[] =>
				ctx.connections
					.candidates(address)
					.filter(({ features }) =>
						features.includes("writeSequence"),
					);

			await check(updateGateways()[0]);
			const index = await ctx.catalog.getIndex(false);
			// Battery and signal may have changed during the download
			const gateways = updateGateways();
			await check(gateways[0]);

			let expected = 0;
			await ctx.connections.withSession(
				address,
				async (session) => {
					// The job may have waited in the queue: check the gateway that is actually
					// used, with a recent signal
					const gatewayId = session.gatewayId;
					const reception = ctx.connections.reception(
						address,
						gatewayId,
					);
					if (
						reception === undefined ||
						reception.ageMs > MAX_RECEPTION_AGE_MS
					) {
						throw new PvvxUpdateError(
							"WEAK_SIGNAL",
							`${gatewayId} has not received the device recently`,
						);
					}
					await check({ gatewayId, rssi: reception.rssi });
					const channel = new PvvxCommandChannel(session, ctx);
					await channel.open();
					const config = parseConfigResponse(
						await channel.request(encodeConfigRequest()),
					);
					if (!config) {
						throw new PvvxProtocolError(
							"The device did not answer like a pvvx firmware",
						);
					}
					const selection = selectImage(
						index,
						config.hardwareId,
						config.version,
					);
					if ("problem" in selection) {
						const id = config.hardwareId ?? "unknown";
						const messages = {
							UP_TO_DATE: `Version ${formatVersion(config.version)} is installed, ${formatVersion(index.version)} is the newest`,
							UNKNOWN_HARDWARE: `Hardware ID ${id} is not in firmware.json`,
							NO_IMAGE: `There is no BLE firmware for hardware ID ${id}`,
						};
						throw new PvvxUpdateError(
							selection.problem,
							messages[selection.problem],
						);
					}
					const { image, length } = await ctx.catalog.getImage(
						selection.path,
					);
					// Loading the image may have taken a while. Gateways deliver advertisements in
					// batches, so a sample from before the connection may have arrived only now:
					// check the newest one.
					await check({
						gatewayId,
						rssi:
							ctx.connections.reception(address, gatewayId)
								?.rssi ?? reception.rssi,
					});
					await this.setStates(address, {
						firmwareStatus: "transferring",
					});
					await transferImage(session, image, length, {
						onProgress: (fraction) =>
							this.reportProgress(address, fraction),
						sleep: (ms) => this.sleep(ms),
					});
					expected = selection.version;
				},
				{
					priority: "high",
					timeoutMs: OTA_SESSION_TIMEOUT_MS,
					// Not through a weaker gateway either, if the best one cannot connect
					gateways: gateways
						.filter(({ rssi }) => rssi >= MIN_RSSI)
						.map(({ gatewayId }) => gatewayId),
				},
			);

			await this.setStates(address, { firmwareStatus: "verifying" });
			await this.verify(address, expected);

			await this.setStates(address, {
				firmwareVersion: formatVersion(expected),
				firmwareAvailable: "",
				firmwareProgress: 100,
				firmwareError: "",
				firmwareStatus: "done",
			});
			if (this.disposed) {
				return false;
			}
			ctx.adapter.log.info(
				`Updated the firmware of ${address} to ${formatVersion(expected)}`,
			);
			return true;
		} catch (e) {
			if (this.disposed) {
				return false;
			}
			const firmwareError = describeError(e);
			ctx.adapter.log.warn(
				`The firmware update of ${address} failed: ${firmwareError}`,
			);
			await this.setStates(address, {
				firmwareStatus: "failed",
				firmwareError,
			});
			return false;
		}
	}

	/**
	 * Waits for the restart and checks that the device runs the new version
	 *
	 * @param address MAC address of the device
	 * @param expected Version byte the device must report after the update
	 */
	private async verify(address: string, expected: number): Promise<void> {
		await this.sleep(VERIFY_DELAY_MS);
		let lastError: unknown;
		for (let attempt = 0; attempt < VERIFY_ATTEMPTS; attempt++) {
			if (attempt > 0) {
				await this.sleep(VERIFY_RETRY_MS);
			}
			let version: number;
			try {
				version = await this.ctx.connections.withSession(
					address,
					async (session) => {
						const channel = new PvvxCommandChannel(
							session,
							this.ctx,
						);
						await channel.open();
						const config = parseConfigResponse(
							await channel.request(encodeConfigRequest()),
						);
						if (!config) {
							throw new PvvxProtocolError(
								"The device did not answer like a pvvx firmware",
							);
						}
						return config.version;
					},
					{ timeoutMs: VERIFY_SESSION_TIMEOUT_MS },
				);
			} catch (e) {
				lastError = e;
				continue;
			}
			if (version === expected) {
				return;
			}
			throw new PvvxUpdateError(
				"VERIFY_FAILED",
				`Version ${formatVersion(version)} after the update, expected ${formatVersion(expected)}`,
			);
		}
		throw new PvvxUpdateError(
			"VERIFY_FAILED",
			`The device could not be reached after the update: ${errorMessage(lastError)}`,
		);
	}

	private reportProgress(address: string, fraction: number): void {
		// 100 only after the new version was read
		const value = Math.floor(fraction * 99);
		const last = this.lastProgress.get(address) ?? 0;
		if (value - last < PROGRESS_STEP) {
			return;
		}
		this.lastProgress.set(address, value);
		void this.setStates(address, { firmwareProgress: value });
	}

	/**
	 * Waits. After dispose() it never resolves, so nothing goes on.
	 *
	 * @param ms Time to wait
	 */
	private sleep(ms: number): Promise<void> {
		return new Promise((resolve) => {
			const timer = this.ctx.setTimeout(() => {
				this.timers.delete(timer);
				if (!this.disposed) {
					resolve();
				}
			}, ms);
			this.timers.add(timer);
		});
	}

	private setStates(
		address: string,
		values: Record<string, ioBroker.StateValue>,
	): Promise<void> {
		return writeStates(
			this.ctx.adapter,
			address,
			values,
			() => this.disposed,
		);
	}

	/** Starts the update of every device with a newer firmware, in the order of the setting */
	private async updateAll(): Promise<void> {
		for (const address of this.options.addresses) {
			let available: unknown;
			try {
				available = (
					await this.ctx.adapter.getStateAsync(
						`${address}.pvvx.firmwareAvailable`,
					)
				)?.val;
			} catch {
				available = undefined;
			}
			if (typeof available === "string" && available !== "") {
				void this.update(address);
			}
		}
	}

	/**
	 * Handles the buttons. Returns true if the state belongs to the updater.
	 *
	 * @param id Full ID of the changed state
	 * @param state The new state, null or undefined if it was deleted
	 */
	public handleStateChange(
		id: string,
		state: ioBroker.State | null | undefined,
	): boolean {
		const prefix = `${this.ctx.adapter.namespace}.`;
		if (!id.startsWith(prefix)) {
			return false;
		}
		const relative = id.slice(prefix.length);

		let action: (() => void) | undefined;
		if (relative === "pvvx.updateAll") {
			action = () => void this.updateAll();
		} else if (relative === "pvvx.checkFirmware") {
			action = () => void this.checkAll(true);
		} else {
			const match = /^(.+)\.pvvx\.firmwareUpdate$/.exec(relative);
			if (!match || !this.options.addresses.includes(match[1])) {
				return false;
			}
			const address = match[1];
			action = () => void this.update(address);
		}

		if (!state || state.ack === true || !state.val || this.disposed) {
			return true;
		}
		this.ctx.adapter.setStateAsync(id, false, true).catch(() => {});
		action();
		return true;
	}

	/** Stops all timers and empties the queue when the adapter unloads. */
	public dispose(): void {
		this.disposed = true;
		for (const timer of this.timers) {
			this.ctx.clearTimeout(timer);
		}
		this.timers.clear();
		if (this.interval !== undefined) {
			this.ctx.clearInterval(this.interval);
			this.interval = undefined;
		}
		this.queue.length = 0;
	}
}
