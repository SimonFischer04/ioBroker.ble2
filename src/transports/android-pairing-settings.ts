import { parseServerList } from "./server-list";

/** Configuration used for looking up Android pairing credentials. */
export type AndroidPairingSettings = Pick<
	ioBroker.AdapterConfig,
	| "remoteServers"
	| "androidPairingProfiles"
	| "androidPairingGateway"
	| "androidPairingFingerprint"
	| "androidPairingToken"
>;

/** Credentials for the TLS pairing endpoint of one configured scanner. */
export interface AndroidPairingProfile {
	/** Full ID of the remote scanner. */
	gatewayId: string;
	/** SHA-256 certificate fingerprint in hexadecimal. */
	fingerprint: string;
	/** Owner token shown by the Android app. */
	token: string;
}

/**
 * Validates credentials before saving or using them.
 *
 * @param gatewayId Full ID of the scanner.
 * @param fingerprint Fingerprint copied from the Android app.
 * @param token Owner token copied from the Android app.
 */
export function parseAndroidPairingProfile(
	gatewayId: string,
	fingerprint: unknown,
	token: unknown,
): AndroidPairingProfile | undefined {
	if (typeof fingerprint !== "string" || typeof token !== "string") {
		return;
	}
	const normalized = fingerprint.trim().replace(/:/g, "").toLowerCase();
	const secret = token.trim();
	if (/^[0-9a-f]{64}$/.test(normalized) && /^[0-9a-f]{64}$/.test(secret)) {
		return { gatewayId, fingerprint: normalized, token: secret };
	}
}

/**
 * Reads per-gateway credentials for configured scanners. The first prototype's
 * credentials are still valid for its selected scanner.
 *
 * @param config The saved adapter settings.
 * @param includeLegacy Whether to include the instance tab's pairing configuration.
 */
export function getAndroidPairingProfiles(
	config: AndroidPairingSettings,
	includeLegacy = true,
): Map<string, AndroidPairingProfile> {
	const profiles = new Map<string, AndroidPairingProfile>();
	const scannerIds = new Set(
		parseServerList(config.remoteServers).servers.map(
			({ gatewayId }) => gatewayId,
		),
	);
	if (
		includeLegacy &&
		config.androidPairingGateway &&
		scannerIds.has(config.androidPairingGateway)
	) {
		const legacy = parseAndroidPairingProfile(
			config.androidPairingGateway,
			config.androidPairingFingerprint,
			config.androidPairingToken,
		);
		if (legacy) {
			profiles.set(legacy.gatewayId, legacy);
		}
	}
	let saved: unknown;
	try {
		saved = JSON.parse(config.androidPairingProfiles ?? "[]");
	} catch {
		return profiles;
	}
	if (!Array.isArray(saved)) {
		return profiles;
	}
	for (const item of saved) {
		if (
			typeof item?.gatewayId !== "string" ||
			!scannerIds.has(item.gatewayId)
		) {
			continue;
		}
		const profile = parseAndroidPairingProfile(
			item.gatewayId,
			item.fingerprint,
			item.token,
		);
		if (profile) {
			profiles.set(profile.gatewayId, profile);
		}
	}
	return profiles;
}
