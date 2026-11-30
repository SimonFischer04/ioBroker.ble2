import { createHash, timingSafeEqual } from "node:crypto";
import { connect } from "node:tls";
import { normalizeAddress } from "../lib/advertisement";
import { GatewayError } from "../lib/gateway-error";
import { parseServerList } from "./server-list";

const PAIRING_PORT = 8735;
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

type PairingSettings = Pick<
	ioBroker.AdapterConfig,
	| "remoteServers"
	| "androidPairingGateway"
	| "androidPairingFingerprint"
	| "androidPairingToken"
>;

/** Diagnostic result of the Android bonding attempt. */
export interface AndroidPairingResult {
	/** The canonical MAC address of the thermometer. */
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
	config: PairingSettings,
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
 */
export async function pairAndroidDevice(
	config: PairingSettings,
	input: unknown,
): Promise<AndroidPairingResult> {
	const { address: rawAddress, pin } = (input ?? {}) as Record<
		string,
		unknown
	>;
	const address = normalizeAddress(rawAddress);
	if (address == null || typeof pin !== "string" || !/^[0-9]{6}$/.test(pin)) {
		throw new GatewayError(
			"INVALID_PAYLOAD",
			"Enter a Bluetooth address and a six-digit PIN.",
		);
	}
	const server = parseServerList(config.remoteServers).servers.find(
		({ gatewayId }) => gatewayId === config.androidPairingGateway,
	);
	const fingerprint =
		typeof config.androidPairingFingerprint === "string"
			? config.androidPairingFingerprint.replace(/:/g, "").trim()
			: "";
	const token = config.androidPairingToken;
	if (
		server == null ||
		!/^[0-9a-f]{64}$/i.test(fingerprint) ||
		typeof token !== "string" ||
		!/^[0-9a-f]{64}$/.test(token)
	) {
		throw new GatewayError(
			"NO_GATEWAY",
			"Save the Android gateway, certificate fingerprint, and owner token first.",
		);
	}
	const response = await exchange(
		server.host,
		Buffer.from(fingerprint, "hex"),
		{
			protocol: PROTOCOL,
			command: "pair",
			address,
			token,
			pin,
		},
	);
	return parseResponse(address, response);
}

function exchange(
	host: string,
	fingerprint: Buffer,
	payload: Record<string, string>,
): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const socket = connect({
			host,
			port: PAIRING_PORT,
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
			"The Android gateway has not seen this thermometer recently.",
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
