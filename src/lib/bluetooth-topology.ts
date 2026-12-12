import type { DeviceRegistry } from "../devices/device-registry";
import type { GatewayRegistry } from "../gateways/gateway-registry";
import { getAndroidPairingProfiles } from "../transports/android-pairing-settings";
import { formatRemoteServer, parseServerList } from "../transports/server-list";
import type { DeviceInfo } from "./gateway-protocol";
import { parseHciIndex } from "./hci-ports";

/** A scanner displayed in the instance's Bluetooth map. */
export interface BluetoothBridge {
	id: string;
	endpoint: string;
	kind: "local" | "android" | "server" | "remote";
	connected: boolean;
}

/** Scanner inventory and per-scanner readings. */
export interface BluetoothTopology {
	bridges: BluetoothBridge[];
	devices: DeviceInfo[];
}

/**
 * Combines configured scanners with live observations for Admin.
 *
 * @param config Effective instance settings.
 * @param gateways The live gateway registry.
 * @param devices The recent Bluetooth devices.
 */
export function getBluetoothTopology(
	config: ioBroker.AdapterConfig,
	gateways: GatewayRegistry,
	devices: DeviceRegistry,
): BluetoothTopology {
	const known = gateways.list();
	const connected = new Set(
		known.filter((g) => g.connected).map((g) => g.id),
	);
	const profiles = getAndroidPairingProfiles(config);
	const bridges: BluetoothBridge[] = [];
	if (config.localScanner !== false && config.localScanner !== null) {
		bridges.push({
			id: "local",
			endpoint: `hci${parseHciIndex(config.hciDevice) ?? 0}`,
			kind: "local",
			connected: connected.has("local"),
		});
	}
	for (const server of parseServerList(config.remoteServers).servers) {
		bridges.push({
			id: server.gatewayId,
			endpoint: formatRemoteServer(server),
			kind: profiles.has(server.gatewayId) ? "android" : "server",
			connected: connected.has(server.gatewayId),
		});
	}
	for (const gateway of known) {
		if (gateway.type === "remote") {
			bridges.push({
				id: gateway.id,
				endpoint: gateway.id,
				kind: "remote",
				connected: gateway.connected,
			});
		}
	}
	return { bridges, devices: devices.getDevices() };
}
