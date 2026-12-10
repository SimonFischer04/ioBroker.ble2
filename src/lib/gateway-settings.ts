import type { AdapterInstance } from "@iobroker/adapter-core";

const SETTINGS_ID = "options.gatewaySettings";
const GATEWAY_KEYS = [
	"localScanner",
	"hciDevice",
	"scanIntervalMinutes",
	"scanWindowSeconds",
	"remoteServers",
	"androidPairingGateway",
	"androidPairingFingerprint",
	"androidPairingToken",
	"androidPairingProfiles",
] as const;

export type GatewaySettings = Pick<
	ioBroker.AdapterConfig,
	(typeof GATEWAY_KEYS)[number]
>;

function selectSettings(source: Partial<GatewaySettings>): GatewaySettings {
	return Object.fromEntries(
		GATEWAY_KEYS.map((key) => [key, source[key]]),
	) as GatewaySettings;
}

/**
 * Loads Device Manager settings at startup. Existing instances use their
 * original settings until their first save in Device Manager.
 *
 * @param adapter The running BLE adapter.
 */
export async function restoreGatewaySettings(
	adapter: AdapterInstance,
): Promise<void> {
	try {
		const object = await adapter.getObjectAsync(SETTINGS_ID);
		if (!object) {
			return;
		}
		const stored: GatewaySettings = JSON.parse(
			adapter.decrypt(object.native.settings),
		);
		Object.assign(adapter.config, selectSettings(stored));
	} catch {
		adapter.log.error("Could not load the saved gateway settings.");
	}
}

/**
 * Saves a complete settings snapshot independently of the instance form,
 * which may still have the original scanner settings open in another tab.
 *
 * @param adapter The running BLE adapter.
 * @param changes The scanner settings being updated.
 */
export async function persistGatewaySettings(
	adapter: AdapterInstance,
	changes: Partial<GatewaySettings>,
): Promise<void> {
	const settings = selectSettings({ ...adapter.config, ...changes });
	await adapter.setObjectAsync(SETTINGS_ID, {
		type: "channel",
		common: { name: "Gateway settings" },
		native: { settings: adapter.encrypt(JSON.stringify(settings)) },
	});
	Object.assign(adapter.config, settings);
}
