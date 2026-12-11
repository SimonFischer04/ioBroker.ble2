import * as utils from "@iobroker/adapter-core";
import { BluetoothDeviceManager } from "./api/bluetooth-device-manager";
import { GatewayDeviceManager } from "./api/gateway-device-manager";
import { CORE_COMMANDS, createMessageHandler } from "./api/message-handler";
import { ConnectionManager } from "./connections/connection-manager";
import { DeviceRegistry } from "./devices/device-registry";
import { GatewayRegistry } from "./gateways/gateway-registry";
import type { PeripheralInfo } from "./lib/advertisement";
import { DevicePresence } from "./lib/device-presence";
import { restoreGatewaySettings } from "./lib/gateway-settings";
import { Global as _ } from "./lib/global";
import { parseHciIndex } from "./lib/hci-ports";
import { extendState } from "./lib/iobroker-objects";
import { ObjectCache } from "./lib/object-cache";
import { PluginHost } from "./lib/plugin-host";
// Load all registered plugins
import plugins from "./plugins";
import { AdvertisementProcessor } from "./scanner/advertisement-processor";
import { fixServiceName, matchesServiceFilter } from "./scanner/service-filter";
import { createAndroidPairing } from "./transports/android-pairing";
import { NobleLocalTransport } from "./transports/noble-local";
import { NobleRemoteTransport } from "./transports/noble-remote";
import { RemoteGatewayTransport } from "./transports/remote-gateway";
import {
	migrateServerSettings,
	parseServerList,
} from "./transports/server-list";
import type { Transport, TransportContext } from "./transports/transport";

let devicePresence: DevicePresence | undefined;
let processor: AdvertisementProcessor | undefined;
let gateways: GatewayRegistry | undefined;
let remoteGateway: RemoteGatewayTransport | undefined;
let connections: ConnectionManager | undefined;
/** Runs the active parts of the plugins, e.g. the connections to a manufacturer's devices */
let pluginHost: PluginHost | undefined;
let handleMessage: ((obj: ioBroker.Message) => void) | undefined;
/** The sources of advertisements that are in use */
const transports: Transport[] = [];

// Adapter-Objekt erstellen
const adapter = utils.adapter({
	name: "ble2",
	// is called when databases are connected and adapter received configuration.
	// start here!
	ready: async () => {
		// Adapter-Instanz global machen
		_.adapter = adapter;

		// Cache objects for 1 minute
		_.objectCache = new ObjectCache(60000);

		// When this start happened. Gateways that keep connections for us learn from it that we restarted.
		const epoch = Date.now();

		// Workaround für fehlende InstanceObjects nach update
		await _.ensureInstanceObjects();

		// Up to 0.14 there was a single remote scan server, which disabled the local Bluetooth adapter
		const migration = migrateServerSettings(adapter.config);
		if (migration?.remoteServers !== undefined) {
			adapter.log.info(
				`Moving the remote scan server "${migration.remoteServers}" to the list of remote scan servers. The local Bluetooth adapter stays disabled as before.`,
			);
		} else if (migration) {
			adapter.log.debug(
				'Removing the obsolete setting "server", "remoteServers" is set',
			);
		}
		if (migration) {
			Object.assign(adapter.config, migration);
			try {
				await adapter.extendForeignObjectAsync(
					`system.adapter.${adapter.namespace}`,
					{ native: migration },
				);
			} catch (e) {
				adapter.log.warn(
					`Could not save the migrated settings: ${(e as Error).message}`,
				);
			}
		}
		await restoreGatewaySettings(adapter);

		// Plugins laden
		_.adapter.log.info(
			`loaded plugins: ${plugins.map((p) => p.name).join(", ")}`,
		);
		const enabledPluginNames: string[] = (adapter.config.plugins || "")
			.split(",")
			.map((p: string) => p.trim().toLowerCase())
			.concat("_default");
		const enabledPlugins = plugins.filter(
			(p) => enabledPluginNames.indexOf(p.name.toLowerCase()) > -1,
		);
		_.adapter.log.info(
			`enabled plugins: ${enabledPlugins.map((p) => p.name).join(", ")}`,
		);

		for (const plugin of enabledPlugins) {
			plugin.initialize?.();
		}

		// Bring the monitored service names into the correct form
		let services: string[] = [];
		if (adapter.config.services === "*") {
			_.adapter.log.info(`monitoring all services`);
		} else {
			services = (adapter.config.services || "")
				.split(",") // get manually defined services
				.concat(...enabledPlugins.map((p) => p.advertisedServices)) // concat with plugin-defined ones
				.reduce((acc, s) => acc.concat(s), [] as string[]) // flatten the arrays
				.map((s) => fixServiceName(s)) // cleanup the names
				.filter((s) => s !== "")
				.reduce((acc: any[], s) => {
					// filter out duplicates
					if (acc.indexOf(s) === -1) {
						acc.push(s);
					}
					return acc;
				}, []);
			_.adapter.log.info(`monitored services: ${services.join(", ")}`);
		}

		const manufacturerIds = [
			...new Set(
				enabledPlugins.flatMap(
					(plugin) => plugin.manufacturerIds ?? [],
				),
			),
		];

		// Limit RSSI updates
		let rssiUpdateInterval = 0;
		if (adapter.config.rssiThrottle != null) {
			rssiUpdateInterval = Math.max(
				0,
				Math.min(10000, adapter.config.rssiThrottle),
			);
		}

		// The gateways are the sources of advertisements: the local Bluetooth adapter,
		// a remote scan server, and those other adapters deliver advertisements for
		const gatewayTimeout =
			typeof adapter.config.gatewayTimeout === "number" &&
			adapter.config.gatewayTimeout > 0
				? adapter.config.gatewayTimeout
				: 60;
		gateways = new GatewayRegistry(adapter, {
			remoteTimeoutMs: gatewayTimeout * 1000,
		});
		await gateways.init();

		if (
			Array.isArray(adapter.config.presenceDevices) &&
			adapter.config.presenceDevices.length > 0
		) {
			devicePresence = new DevicePresence(
				adapter,
				adapter.config.presenceDevices,
				async (deviceId, present): Promise<void> => {
					const stateId = `${deviceId}.present`;
					await extendState(stateId, {
						id: "present",
						common: {
							name: "Present",
							type: "boolean",
							role: "indicator",
							read: true,
							write: false,
						},
					});
					await adapter.setStateChangedAsync(stateId, present, true);
				},
			);
			try {
				const objects = await adapter.getAdapterObjectsAsync();
				const prefix = `${adapter.namespace}.`;
				for (const [id, object] of Object.entries(objects)) {
					if (object.type === "device" && id.startsWith(prefix)) {
						devicePresence.restore(id.slice(prefix.length));
					}
				}
			} catch (error) {
				adapter.log.warn(
					`Could not restore presence states: ${String(error)}`,
				);
			}
		}

		const devices = new DeviceRegistry();
		processor = new AdvertisementProcessor(
			{
				plugins: enabledPlugins,
				allowEmptyDevices: !!adapter.config.allowEmptyDevices,
				discoveryAllowlist: adapter.config.discoveryAllowlist,
				rssiUpdateInterval,
				rssiTimeoutSeconds: adapter.config.rssiTimeoutSeconds ?? 0,
				devicePresence,
			},
			devices,
			gateways,
		);
		await processor.restoreRssiTimers();
		await processor.startSuggestions();
		await adapter.setStateAsync("info.androidPairing", "", true);
		const handleAdvertisement = (peripheral: PeripheralInfo): void => {
			processor!.process(peripheral).catch((e) => {
				adapter.log.error(
					`Could not handle the advertisement of ${peripheral.address}: ${
						(e as Error).message
					}`,
				);
			});
		};
		// The same path for every source of advertisements
		const transportContext: TransportContext = {
			adapter,
			gateways,
			onAdvertisement: (peripheral) => {
				// Connections need to know every device in range, also the ones that are not decoded
				devices.track(peripheral);
				// Plugins that connect to devices need to know when they are in range
				pluginHost?.observe(peripheral);
				// The local scanner filters itself already, the others are filtered here
				if (
					matchesServiceFilter(peripheral, services, manufacturerIds)
				) {
					handleAdvertisement(peripheral);
				}
			},
		};

		// monitor our own states and objects
		adapter.subscribeStates("*");
		adapter.subscribeObjects("*");

		// Beim Start des Adapters sicher stellen, dass keine neuen Geräte erfasst werden,
		// bis der User es explizit erlaubt.
		await adapter.setStateAsync("options.allowNewDevices", false, true);

		// The local scanner applies the service filter while scanning. Advertisements from other
		// adapters and from remote scan servers are filtered here, so every source behaves the same.

		// Other adapters can always deliver advertisements
		remoteGateway = new RemoteGatewayTransport(transportContext, epoch);
		transports.push(remoteGateway);
		// Connections through a gateway that went offline have ended
		gateways.onGatewayOffline = (gatewayId) =>
			remoteGateway?.gatewayOffline(gatewayId);
		// Connections to devices, through the gateways other adapters provide
		connections = new ConnectionManager({
			log: adapter.log,
			devices,
			gateways,
			provider: remoteGateway,
			setTimeout: (callback, ms) => adapter.setTimeout(callback, ms),
			clearTimeout: (timer) => adapter.clearTimeout(timer),
		});

		// The active parts of the plugins, started once the transports run
		pluginHost = new PluginHost(adapter.log);

		const androidPairing = createAndroidPairing(adapter.config);
		new GatewayDeviceManager(adapter, gateways, androidPairing);
		new BluetoothDeviceManager(adapter, devices, gateways);
		handleMessage = createMessageHandler({
			adapter,
			gateways,
			devices,
			remoteGateway,
			connections,
			plugins: pluginHost,
			androidPairing,
		});

		// And start scanning: with the Bluetooth adapter of this host and with the remote scan
		// servers, all at the same time
		const useLocalScanner =
			adapter.config.localScanner !== false &&
			adapter.config.localScanner !== null;
		const { servers, invalid } = parseServerList(
			adapter.config.remoteServers,
		);
		for (const entry of invalid) {
			adapter.log.warn(
				`Ignoring the invalid remote scan server "${entry}", expected host or host:port`,
			);
		}
		if (useLocalScanner && !process.env.TESTING) {
			transports.push(
				new NobleLocalTransport(transportContext, {
					services,
					manufacturerIds,
					hciDevice: parseHciIndex(adapter.config.hciDevice),
				}),
			);
		}
		for (const server of servers) {
			transports.push(
				new NobleRemoteTransport(transportContext, server, {
					// info.driverState has a single source: the local Bluetooth adapter, or the only
					// remote scan server, as up to 0.14
					reportDriverState: !useLocalScanner && servers.length === 1,
				}),
			);
		}
		if (!useLocalScanner && servers.length === 0) {
			adapter.log.info(
				"The local Bluetooth adapter is not used, waiting for advertisements from external gateways",
			);
		}
		for (const transport of transports) {
			transport.start();
		}

		// The selected plugins, the same as for decoding (setting "plugins")
		pluginHost.start(
			enabledPlugins,
			{ adapter, connections, devices },
			CORE_COMMANDS,
		);
	},

	// is called when adapter shuts down - callback has to be called under any circumstances!
	unload: (callback) => {
		try {
			// No new jobs for the connections
			pluginHost?.dispose();
			// Before the transports, so the sessions can still say goodbye to their gateways
			connections?.dispose();
			for (const transport of transports) {
				transport.stop();
			}
			processor?.dispose();
			devicePresence?.stop();
			gateways?.dispose();
			_.objectCache?.dispose();
		} catch (error) {
			adapter.log.warn(
				`Could not finish cleanup: ${error instanceof Error ? error.message : "Unknown error"}`,
			);
		}
		callback();
	},

	// is called if a subscribed object changes
	objectChange: (id, obj) => {
		if (obj) {
			// it has just been changed, so update the cached object
			_.objectCache.updateObject(obj);
			processor?.observeObject(id);
		} else {
			// it has been deleted, so delete it from the cache
			_.objectCache.invalidateObject(id);
			processor?.removeState(id);
			const prefix = `${adapter.namespace}.`;
			if (id.startsWith(prefix)) {
				devicePresence?.remove(
					id.slice(prefix.length).replace(/\.present$/, ""),
				);
			}
		}
	},

	// is called if a subscribed state changes
	stateChange: (id, state) => {
		processor?.observeState(id, state);
		if (
			/options\.allowNewDevices$/.test(id) &&
			id.startsWith(adapter.namespace) &&
			state != undefined &&
			!state.ack
		) {
			if (typeof state.val === "boolean") {
				// ACK the state change
				_.adapter.setState(id, state.val, true);
				processor?.setAllowNewDevices(state.val);
			}
			return;
		}

		// States of the plugins, e.g. buttons
		if (pluginHost?.handleStateChange(id, state)) {
			return;
		}

		// When an instance that delivers advertisements stops, its gateways are offline
		remoteGateway?.handleStateChange(id, state);
	},

	// eslint-disable-next-line @typescript-eslint/require-await
	message: async (obj) => {
		if (handleMessage) {
			if (!obj?.command.startsWith("dm:")) {
				handleMessage(obj);
			}
		} else if (obj?.callback) {
			// The adapter is still starting
			adapter.sendTo(
				obj.from,
				obj.command,
				{ error: "The adapter is not ready yet" },
				obj.callback,
			);
		}
	},
});
