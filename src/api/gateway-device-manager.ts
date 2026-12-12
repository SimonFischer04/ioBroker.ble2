import type { AdapterInstance } from "@iobroker/adapter-core";
import {
	ACTIONS,
	DeviceManagement,
	type ActionContext,
	type DeviceInfo,
	type DeviceLoadContext,
	type DeviceRefresh,
	type DeviceStatus,
	type InstanceDetails,
	type JsonFormSchema,
} from "@iobroker/dm-utils";
import { toObjectId, type GatewayRegistry } from "../gateways/gateway-registry";
import { errorMessage } from "../lib/gateway-error";
import {
	persistGatewaySettings,
	type GatewaySettings,
} from "../lib/gateway-settings";
import {
	describeAndroidPairing,
	type createAndroidPairing,
} from "../transports/android-pairing";
import {
	ANDROID_PAIRING_PORT,
	ANDROID_SETUP_MAX_LENGTH,
	getAndroidPairingProfiles,
	parseAndroidPairingProfile,
	parseAndroidPairingSetup,
	type AndroidPairingProfile,
} from "../transports/android-pairing-settings";
import {
	DEFAULT_SERVER_PORT,
	formatRemoteServer,
	parseServer,
	parseServerList,
	type RemoteServer,
} from "../transports/server-list";
import { editHostBluetooth } from "./host-bluetooth-settings";

const DEVICE_TYPE_FORM: JsonFormSchema = {
	type: "panel",
	items: {
		deviceType: {
			type: "select",
			label: "Device type",
			options: [
				{ value: "local", label: "Host Bluetooth adapter" },
				{ value: "remote", label: "Remote gateway" },
			],
		},
	},
};

const GATEWAY_FORM: JsonFormSchema = {
	type: "panel",
	items: {
		androidSetup: {
			type: "password",
			label: "Android gateway setup",
			help: "Paste the setup copied from the Android app to enter all three values and enable PIN pairing.",
			maxLength: ANDROID_SETUP_MAX_LENGTH,
		},
		endpoint: {
			type: "text",
			label: "Remote scanner address",
			help: `Enter a host or host:port (default ${DEFAULT_SERVER_PORT}). For Android, use the Remote scanner address. The secure pairing port ${ANDROID_PAIRING_PORT} is used automatically. Saving restarts the BLE adapter.`,
			disabled: "!!data.androidSetup",
		},
		android: {
			type: "checkbox",
			label: "Enable Android PIN pairing",
			disabled: "!!data.androidSetup",
		},
		fingerprint: {
			type: "text",
			label: "TLS certificate fingerprint",
			hidden: "!data.android || !!data.androidSetup",
		},
		token: {
			type: "password",
			label: "Android owner token",
			help: "Leave blank to keep the token for the current certificate.",
			hidden: "!data.android || !!data.androidSetup",
		},
	},
};

const PAIRING_FORM: JsonFormSchema = {
	type: "panel",
	items: {
		address: { type: "text", label: "Bluetooth MAC address" },
		pin: { type: "password", label: "Pairing PIN", maxLength: 6 },
	},
};

/** Lists the adapter's gateways and manages its local and TCP scanners. */
export class GatewayDeviceManager extends DeviceManagement {
	private saving = false;

	/**
	 * Registers the Device Manager message listener.
	 *
	 * @param adapter The running BLE adapter.
	 * @param gateways The live gateway registry.
	 * @param pair The shared Android pairing function.
	 */
	public constructor(
		adapter: AdapterInstance,
		private readonly gateways: GatewayRegistry,
		private readonly pair: ReturnType<typeof createAndroidPairing>,
	) {
		super(adapter);
	}

	protected override get log(): ioBroker.Logger {
		// The library's debug output includes form submissions, which can contain tokens and PINs.
		return { ...super.log, debug: () => undefined };
	}

	protected override getInstanceInfo(): InstanceDetails {
		return {
			apiVersion: "v3",
			actions: [
				{
					id: "addDevice",
					icon: "add",
					title: "Add device",
					handler: async (context) => ({
						refresh: await this.addDevice(context),
					}),
				},
			],
		};
	}

	protected override loadDevices(context: DeviceLoadContext<string>): void {
		const profiles = getAndroidPairingProfiles(this.adapter.config);
		const { servers } = parseServerList(this.adapter.config.remoteServers);
		const discovered = this.gateways
			.list()
			.filter(({ type }) => type === "remote");
		const hasHost = this.adapter.config.localScanner !== null;
		context.setTotalDevices(
			Number(hasHost) + servers.length + discovered.length,
		);
		if (hasHost) {
			context.addDevice(this.hostDevice());
		}
		for (const server of servers) {
			context.addDevice(
				this.scannerDevice(server, profiles.has(server.gatewayId)),
			);
		}
		for (const gateway of discovered) {
			context.addDevice({
				id: gateway.id,
				name: gateway.id,
				status: this.connectionStatus(gateway.id),
			});
		}
	}

	private connectionStatus(gatewayId: string): DeviceStatus {
		return {
			connection: {
				stateId: `${this.adapter.namespace}.gateways.${toObjectId(gatewayId)}.connected`,
				mapping: { true: "connected", false: "disconnected" },
			},
		};
	}

	private hostDevice(): DeviceInfo<string> {
		const enabled = this.adapter.config.localScanner !== false;
		return {
			id: "local",
			name: "Local Bluetooth adapter",
			enabled,
			status: enabled ? this.connectionStatus("local") : "disconnected",
			actions: [
				{
					id: ACTIONS.ENABLE_DISABLE,
					handler: async (_, context) => ({
						refresh: (await this.saveSettings(context, {
							localScanner:
								this.adapter.config.localScanner === false,
						}))
							? "all"
							: "none",
					}),
				},
				{
					id: "settings",
					icon: "settings",
					description: "Configure host Bluetooth",
					handler: async (_, context) => ({
						refresh: (await this.editHost(context))
							? "all"
							: "none",
					}),
				},
				{
					id: "remove",
					icon: "delete",
					description: "Remove host Bluetooth adapter",
					handler: async (_, context) => ({
						refresh: (await this.removeHost(context))
							? "all"
							: "none",
					}),
				},
			],
		};
	}

	private scannerDevice(
		server: RemoteServer,
		android: boolean,
	): DeviceInfo<string> {
		const { gatewayId } = server;
		const device: DeviceInfo<string> = {
			id: gatewayId,
			name: formatRemoteServer(server),
			model: android ? "Android BLE proxy" : "Remote BLE scanner",
			status: this.connectionStatus(gatewayId),
			actions: [
				{
					id: "settings",
					icon: "settings",
					description: "Edit remote gateway",
					handler: async (_, context) => ({
						refresh: (await this.editGateway(context, server))
							? "all"
							: "none",
					}),
				},
				{
					id: "remove",
					icon: "delete",
					description: "Remove remote gateway",
					handler: async (_, context) => ({
						refresh: (await this.removeGateway(context, server))
							? "all"
							: "none",
					}),
				},
			],
		};
		if (android) {
			device.actions?.push({
				id: "pair",
				icon: "pair",
				title: "Pair Bluetooth device",
				handler: (id, context) => this.pairDevice(id, context),
			});
		}
		return device;
	}

	private async addDevice(context: ActionContext): Promise<boolean> {
		const form = await context.showForm(DEVICE_TYPE_FORM, {
			title: "Add device",
			data: { deviceType: "local" },
			ignoreApplyDisabled: true,
		});
		switch (form?.deviceType) {
			case "local":
				return this.editHost(context);
			case "remote":
				return this.editGateway(context);
			default:
				return false;
		}
	}

	private async editHost(context: ActionContext): Promise<boolean> {
		const changes = await editHostBluetooth(context, this.adapter.config);
		return changes ? this.saveSettings(context, changes) : false;
	}

	private async removeHost(context: ActionContext): Promise<boolean> {
		if (
			!(await context.showConfirmation(
				"Remove the host Bluetooth adapter? Saving restarts the BLE adapter.",
			))
		) {
			return false;
		}
		return this.saveSettings(context, { localScanner: null });
	}

	private async editGateway(
		context: ActionContext,
		previous?: RemoteServer,
	): Promise<boolean> {
		const profile =
			previous &&
			getAndroidPairingProfiles(this.adapter.config).get(
				previous.gatewayId,
			);
		const form = await context.showForm(GATEWAY_FORM, {
			title: previous ? "Edit remote gateway" : "Add remote gateway",
			data: {
				androidSetup: "",
				endpoint: previous ? formatRemoteServer(previous) : "",
				android: profile !== undefined,
				fingerprint: profile?.fingerprint ?? "",
				token: "",
			},
		});
		if (!form) {
			return false;
		}
		const setup =
			typeof form.androidSetup === "string"
				? form.androidSetup.trim()
				: "";
		const imported = setup ? parseAndroidPairingSetup(setup) : undefined;
		if (setup && !imported) {
			await context.showMessage(
				"Copy the gateway setup in the Android app and paste the complete value.",
			);
			return false;
		}
		const server =
			imported?.server ??
			(typeof form.endpoint === "string"
				? parseServer(form.endpoint.trim())
				: undefined);
		if (!server) {
			await context.showMessage(
				"Enter a valid scanner address as host or host:port.",
			);
			return false;
		}
		if (
			(imported || form.android === true) &&
			server.port === ANDROID_PAIRING_PORT
		) {
			await context.showMessage(
				`Use the Remote scanner address on port ${DEFAULT_SERVER_PORT}. The adapter uses port ${ANDROID_PAIRING_PORT} separately for secure pairing.`,
			);
			return false;
		}
		let nextProfile = imported?.profile;
		if (!nextProfile && form.android === true) {
			const fingerprint =
				typeof form.fingerprint === "string"
					? form.fingerprint.trim().replace(/:/g, "").toLowerCase()
					: "";
			const token =
				form.token ||
				(fingerprint === profile?.fingerprint
					? profile.token
					: undefined);
			nextProfile = parseAndroidPairingProfile(
				server.gatewayId,
				fingerprint,
				token,
			);
			if (!nextProfile) {
				await context.showMessage(
					"Enter the certificate fingerprint and owner token shown by the Android app.",
				);
				return false;
			}
		}
		return this.saveGateway(
			context,
			previous?.gatewayId,
			server,
			nextProfile,
		);
	}

	private async removeGateway(
		context: ActionContext,
		server: RemoteServer,
	): Promise<boolean> {
		if (
			!(await context.showConfirmation(
				`Remove remote gateway ${formatRemoteServer(server)}? Saving restarts the BLE adapter.`,
			))
		) {
			return false;
		}
		return this.saveGateway(context, server.gatewayId);
	}

	private async saveGateway(
		context: ActionContext,
		previousId?: string,
		server?: RemoteServer,
		profile?: AndroidPairingProfile,
	): Promise<boolean> {
		const config = this.adapter.config;
		const { servers, invalid } = parseServerList(config.remoteServers);
		const remaining = servers.filter(
			({ gatewayId }) => gatewayId !== previousId,
		);
		if (previousId && remaining.length === servers.length) {
			await context.showMessage(
				"This remote gateway has already been removed.",
			);
			return false;
		}
		if (
			server &&
			remaining.some(({ gatewayId }) => gatewayId === server.gatewayId)
		) {
			await context.showMessage(
				"This remote scanner is already configured.",
			);
			return false;
		}
		if (server) {
			remaining.push(server);
		}
		const profiles = getAndroidPairingProfiles(config, false);
		if (previousId) {
			profiles.delete(previousId);
		}
		if (profile) {
			profiles.set(profile.gatewayId, profile);
		}
		const changes = {
			remoteServers: [
				...remaining.map(formatRemoteServer),
				...invalid,
			].join("\n"),
			androidPairingProfiles: JSON.stringify([...profiles.values()]),
			...(previousId &&
				previousId === config.androidPairingGateway && {
					androidPairingGateway: profile?.gatewayId ?? "",
					androidPairingFingerprint: "",
					androidPairingToken: "",
				}),
		};
		return this.saveSettings(context, changes);
	}

	private async saveSettings(
		context: ActionContext,
		changes: Partial<GatewaySettings>,
	): Promise<boolean> {
		if (this.saving) {
			await context.showMessage(
				"Gateway settings are already being saved. Try again shortly.",
			);
			return false;
		}
		this.saving = true;
		let persisted = false;
		try {
			await persistGatewaySettings(this.adapter, changes);
			persisted = true;
			// js-controller restarts the instance when its configuration changes.
			await this.adapter.updateConfig({
				gatewaySettingsChangedAt: Date.now(),
			});
			return true;
		} catch {
			// Release the save lock before waiting for the dialog to close.
		} finally {
			this.saving = false;
		}
		await context.showMessage(
			persisted
				? "Gateway settings were saved, but the BLE adapter could not be restarted."
				: "Could not save the gateway settings.",
		);
		return persisted;
	}

	private async pairDevice(
		gatewayId: string,
		context: ActionContext,
	): Promise<{ refresh: DeviceRefresh }> {
		const form = await context.showForm(PAIRING_FORM, {
			title: "Pair Bluetooth device",
		});
		if (!form) {
			return { refresh: "none" };
		}
		const progress = await context.openProgress(
			"Pairing Bluetooth device",
			{
				indeterminate: true,
			},
		);
		let status: string;
		try {
			status = describeAndroidPairing(
				await this.pair({
					gatewayId,
					address: form.address,
					pin: form.pin,
				}),
			);
		} catch (error) {
			status = errorMessage(error);
		} finally {
			await progress.close();
		}
		await context.showMessage(status);
		return { refresh: "none" };
	}
}
