import { createHash, timingSafeEqual } from "node:crypto";
import { connect } from "node:tls";
import { normalizeAddress } from "../lib/advertisement";
import { GatewayError } from "../lib/gateway-error";
import {
	ANDROID_PAIRING_PORT,
	getAndroidPairingProfiles,
	type AndroidPairingProfile,
	type AndroidPairingSettings,
} from "./android-pairing-settings";
import { parseServerList } from "./server-list";

const PROTOCOL = "ble-proxy-pairing/1";
const TIMEOUT_MS = 55_000;
const RESPONSE_LIMIT = 4096;
const STATES = [
	"bonded",
	"already_bonded",
	"already_pairing",
	"busy",
	"not_started",
	"not_bonded",
	"timed_out",
	"permission_denied",
	"gateway_stopped",
];
const PIN_DELIVERIES = [
	"submitted",
	"system_dialog",
	"platform_rejected",
	"not_requested",
];

/** Diagnostic result of the Android bonding attempt. */
export interface AndroidPairingResult {
	/** The canonical MAC address of the Bluetooth device. */
	address: string;
	/** The final bond state reported by Android. */
	state: string;
	/** Whether Android accepted the PIN or requires local input. */
	pinDelivery: string;
	/** The Android pairing variant if a pairing request arrived. */
	pairingVariant: number | null;
}

/**
 * Lists the configured scanners for the Android gateway selector.
 *
 * @param config The adapter's scanner settings.
 */
export function androidPairingOptions(
	config: AndroidPairingSettings,
): { label: string; value: string }[] {
	return parseServerList(config.remoteServers).servers.map(
		({ gatewayId }) => ({
			label: gatewayId.slice("server:".length),
			value: gatewayId,
		}),
	);
}

/**
 * Sends the PIN to a previously configured, certificate-pinned Android gateway.
 *
 * @param config The adapter's scanner and pairing settings.
 * @param input The address and PIN from the pairing request.
 * @param active Gateways with another pairing attempt in progress.
 */
export async function pairAndroidDevice(
	config: AndroidPairingSettings,
	input: unknown,
	active = new Set<string>(),
): Promise<AndroidPairingResult> {
	const {
		address: rawAddress,
		pin,
		gatewayId,
	} = (input ?? {}) as Record<string, unknown>;
	const address = normalizeAddress(rawAddress);
	if (address == null || typeof pin !== "string" || !/^[0-9]{6}$/.test(pin)) {
		throw new GatewayError(
			"INVALID_PAYLOAD",
			"Enter a Bluetooth address and a six-digit PIN.",
		);
	}
	const profile = selectAndroidPairingProfile(config, gatewayId);
	const server = parseServerList(config.remoteServers).servers.find(
		({ gatewayId }) => gatewayId === profile?.gatewayId,
	);
	if (!profile || !server) {
		throw new GatewayError(
			"NO_GATEWAY",
			"Save the Android gateway, certificate fingerprint, and owner token first.",
		);
	}
	if (active.has(server.gatewayId)) {
		throw new GatewayError(
			"NO_FREE_SLOT",
			"Pairing is already in progress on this Android gateway.",
		);
	}
	active.add(server.gatewayId);
	try {
		const response = await exchange(
			server.host,
			Buffer.from(profile.fingerprint, "hex"),
			{
				protocol: PROTOCOL,
				command: "pair",
				address,
				token: profile.token,
				pin,
			},
		);
		return parseResponse(address, response);
	} finally {
		active.delete(server.gatewayId);
	}
}

function selectAndroidPairingProfile(
	config: AndroidPairingSettings,
	gatewayId: unknown,
): AndroidPairingProfile | undefined {
	const profiles = getAndroidPairingProfiles(config);
	if (gatewayId !== undefined) {
		return typeof gatewayId === "string"
			? profiles.get(gatewayId)
			: undefined;
	}
	if (
		config.androidPairingGateway &&
		profiles.has(config.androidPairingGateway)
	) {
		return profiles.get(config.androidPairingGateway);
	}
	if (profiles.size > 1) {
		throw new GatewayError(
			"NO_GATEWAY",
			"Select the Android gateway to pair through.",
		);
	}
	return profiles.values().next().value;
}

/**
 * Creates a pairing function shared by Admin and Device Manager.
 *
 * @param config The settings of the running adapter.
 */
export function createAndroidPairing(
	config: AndroidPairingSettings,
): (input: unknown) => Promise<AndroidPairingResult> {
	const active = new Set<string>();
	return (input: unknown): Promise<AndroidPairingResult> =>
		pairAndroidDevice(config, input, active);
}

/**
 * Turns the Android result into a status for the user.
 *
 * @param result The pairing response from Android.
 */
export function describeAndroidPairing(result: AndroidPairingResult): string {
	const { state, pinDelivery, pairingVariant } = result;
	if (state === "bonded" || state === "already_bonded") {
		return state === "already_bonded"
			? "Bluetooth device already paired."
			: "Bluetooth device paired.";
	}
	if (
		pinDelivery === "system_dialog" ||
		pinDelivery === "platform_rejected"
	) {
		return "Android requires the PIN in its system pairing dialog.";
	}
	if (state === "not_bonded" && pinDelivery === "not_requested") {
		return "Android ended pairing before asking for a PIN. Check that the device is in range and available for a Bluetooth connection.";
	}
	return `Pairing ended with ${state} (PIN ${pinDelivery}, variant ${pairingVariant ?? "unknown"}).`;
}

function exchange(
	host: string,
	fingerprint: Buffer,
	payload: Record<string, string>,
): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const socket = connect({
			host,
			port: ANDROID_PAIRING_PORT,
			minVersion: "TLSv1.2",
			// The demo's self-signed certificate is checked before any data is sent.
			rejectUnauthorized: false,
		});
		let received = Buffer.alloc(0);
		function fail(code: "GATT_ERROR" | "TIMEOUT", reason: string): void {
			reject(new GatewayError(code, reason));
			socket.destroy();
		}
		const deadline = setTimeout(
			() =>
				fail("TIMEOUT", "The Android gateway did not respond in time."),
			TIMEOUT_MS,
		).unref();
		socket.once("secureConnect", () => {
			const certificate = socket.getPeerCertificate().raw;
			if (
				!certificate ||
				!timingSafeEqual(
					createHash("sha256").update(certificate).digest(),
					fingerprint,
				)
			) {
				fail(
					"GATT_ERROR",
					"The Android gateway certificate fingerprint does not match.",
				);
				return;
			}
			socket.write(`${JSON.stringify(payload)}\n`);
		});
		socket.on("data", (chunk: Buffer) => {
			const lineEnd = chunk.indexOf(10);
			const line = lineEnd === -1 ? chunk : chunk.subarray(0, lineEnd);
			if (received.length + line.length > RESPONSE_LIMIT) {
				fail(
					"GATT_ERROR",
					"The Android gateway response exceeded its size limit.",
				);
				return;
			}
			received = Buffer.concat([received, line]);
			if (lineEnd !== -1) {
				try {
					resolve(JSON.parse(received.toString("utf8")));
					socket.destroy();
				} catch {
					fail(
						"GATT_ERROR",
						"The Android gateway returned an invalid response.",
					);
				}
			}
		});
		socket.once("close", () => {
			clearTimeout(deadline);
			reject(
				new GatewayError(
					"GATT_ERROR",
					"The Android gateway disconnected.",
				),
			);
		});
		socket.once("error", () =>
			fail("GATT_ERROR", "Could not connect to the Android gateway."),
		);
	});
}

function parseResponse(address: string, value: unknown): AndroidPairingResult {
	const reply = (value ?? {}) as Record<string, unknown>;
	if (reply.ok === false && reply.error === "unauthorized") {
		throw new GatewayError(
			"GATT_ERROR",
			"The Android gateway declined the owner token.",
		);
	}
	if (reply.ok === false && reply.error === "device_not_seen") {
		throw new GatewayError(
			"NO_GATEWAY",
			"The Android gateway has not seen this Bluetooth device recently.",
		);
	}
	if (
		reply.address !== address ||
		typeof reply.ok !== "boolean" ||
		typeof reply.state !== "string" ||
		!STATES.includes(reply.state) ||
		typeof reply.pinDelivery !== "string" ||
		!PIN_DELIVERIES.includes(reply.pinDelivery) ||
		reply.ok !==
			(reply.state === "bonded" || reply.state === "already_bonded") ||
		!(
			reply.pairingVariant === null ||
			(typeof reply.pairingVariant === "number" &&
				Number.isInteger(reply.pairingVariant))
		)
	) {
		throw new GatewayError(
			"GATT_ERROR",
			"The Android gateway returned an invalid pairing result.",
		);
	}
	return {
		address,
		state: reply.state,
		pinDelivery: reply.pinDelivery,
		pairingVariant: reply.pairingVariant,
	};
}
