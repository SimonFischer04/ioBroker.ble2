import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import type { ConnectionOptions } from "node:tls";
import { expect } from "chai";
import * as proxyquire from "proxyquire";
import type * as PairingModule from "./android-pairing";

const address = "a4:c1:38:12:34:56";
const pin = "001234";
const token = "a".repeat(64);
const certificate = Buffer.from("demo gateway certificate");
const settings = {
	remoteServers: "phone.local\nother.local",
	androidPairingGateway: "server:phone.local:8734",
	androidPairingFingerprint: createHash("sha256")
		.update(certificate)
		.digest("hex"),
	androidPairingToken: token,
};

function fixture(reply: object, certificates: Record<string, Buffer> = {}) {
	const connections: { host?: string; port?: number }[] = [];
	const requests: unknown[] = [];
	class TestSocket extends EventEmitter {
		constructor(private readonly peer: Buffer) {
			super();
		}

		getPeerCertificate() {
			return { raw: this.peer };
		}

		write(line: string) {
			requests.push(JSON.parse(line));
			queueMicrotask(() => {
				const response = JSON.stringify(reply);
				this.emit("data", Buffer.from(response.slice(0, 10)));
				this.emit("data", Buffer.from(`${response.slice(10)}\n`));
			});
		}

		destroy() {
			this.emit("close");
		}
	}

	const module = proxyquire.noPreserveCache()<typeof PairingModule>(
		"./android-pairing",
		{
			"node:tls": {
				connect: ({ host, port }: ConnectionOptions) => {
					connections.push({ host, port });
					const socket = new TestSocket(
						certificates[host ?? ""] ?? certificate,
					);
					queueMicrotask(() => socket.emit("secureConnect"));
					return socket;
				},
			},
		},
	);
	return { ...module, connections, requests };
}

describe("Android gateway pairing", () => {
	it("uses the selected scanner and forwards a six-digit PIN including leading zeroes", async () => {
		const status = {
			address,
			state: "bonded",
			pinDelivery: "submitted",
			pairingVariant: 0,
		};
		const {
			pairAndroidDevice,
			androidPairingOptions,
			connections,
			requests,
		} = fixture({ ok: true, ...status });
		expect(androidPairingOptions(settings)).to.deep.equal([
			{ label: "phone.local:8734", value: "server:phone.local:8734" },
			{ label: "other.local:8734", value: "server:other.local:8734" },
		]);
		expect(
			await pairAndroidDevice(settings, {
				address: address.toUpperCase(),
				pin,
			}),
		).to.deep.equal(status);
		expect(connections).to.deep.equal([
			{ host: "phone.local", port: 8735 },
		]);
		expect(requests).to.deep.equal([
			{
				protocol: "ble-proxy-pairing/1",
				command: "pair",
				address,
				token,
				pin,
			},
		]);
	});

	it("sends neither the PIN nor the token if the gateway fingerprint does not match", async () => {
		const { pairAndroidDevice, requests } = fixture({});
		await expect(
			pairAndroidDevice(
				{ ...settings, androidPairingFingerprint: "b".repeat(64) },
				{ address, pin },
			),
		).to.be.rejectedWith(
			"The Android gateway certificate fingerprint does not match.",
		);
		expect(requests).to.deep.equal([]);
	});

	it("rejects an unconfigured scanner or an invalid PIN before opening a connection", async () => {
		const { pairAndroidDevice, connections } = fixture({});
		await expect(
			pairAndroidDevice(
				{
					...settings,
					androidPairingGateway: "server:unknown.local:8734",
				},
				{ address, pin },
			),
		).to.be.rejectedWith(
			"Save the Android gateway, certificate fingerprint, and owner token first.",
		);
		await expect(
			pairAndroidDevice(settings, { address, pin: 1234 }),
		).to.be.rejectedWith("Enter a Bluetooth address and a six-digit PIN.");
		expect(connections).to.deep.equal([]);
	});

	it("preserves a pairing request that requires the Android system dialog", async () => {
		const status = {
			address,
			state: "timed_out",
			pinDelivery: "system_dialog",
			pairingVariant: 1,
		};
		const { pairAndroidDevice } = fixture({ ok: false, ...status });
		expect(
			await pairAndroidDevice(settings, { address, pin }),
		).to.deep.equal(status);
	});

	it("reports when Android ends pairing before it requests the PIN", async () => {
		const { pairAndroidDevice, describeAndroidPairing } = fixture({
			ok: false,
			address,
			state: "not_bonded",
			pinDelivery: "not_requested",
			pairingVariant: null,
		});
		const result = await pairAndroidDevice(settings, { address, pin });
		expect(describeAndroidPairing(result)).to.equal(
			"Android ended pairing before asking for a PIN. Check that the thermometer is in range and available for a Bluetooth connection.",
		);
	});

	it("routes concurrent requests using the selected gateway's certificate and token", async () => {
		const otherCertificate = Buffer.from("second demo gateway certificate");
		const otherToken = "c".repeat(64);
		const otherGateway = "server:other.local:8734";
		const status = {
			address,
			state: "bonded",
			pinDelivery: "submitted",
			pairingVariant: 0,
		};
		const { createAndroidPairing, connections, requests } = fixture(
			{ ok: true, ...status },
			{ "other.local": otherCertificate },
		);
		const pair = createAndroidPairing({
			...settings,
			androidPairingProfiles: JSON.stringify([
				{
					gatewayId: otherGateway,
					fingerprint: createHash("sha256")
						.update(otherCertificate)
						.digest("hex"),
					token: otherToken,
				},
			]),
		});
		const phone = pair({
			gatewayId: settings.androidPairingGateway,
			address,
			pin,
		});
		const retry = pair({
			gatewayId: settings.androidPairingGateway,
			address,
			pin,
		});
		const other = pair({ gatewayId: otherGateway, address, pin });
		await expect(retry).to.be.rejectedWith(
			"Pairing is already in progress on this Android gateway.",
		);
		expect(await Promise.all([phone, other])).to.deep.equal([
			status,
			status,
		]);
		expect(connections).to.deep.equal([
			{ host: "phone.local", port: 8735 },
			{ host: "other.local", port: 8735 },
		]);
		expect(requests).to.deep.equal(
			[token, otherToken].map((ownerToken) => ({
				protocol: "ble-proxy-pairing/1",
				command: "pair",
				address,
				token: ownerToken,
				pin,
			})),
		);
	});

	it("requires an explicit selection when several managed gateways have credentials", async () => {
		const { pairAndroidDevice, connections } = fixture({});
		const config = {
			remoteServers: settings.remoteServers,
			androidPairingProfiles: JSON.stringify(
				["phone", "other"].map((host) => ({
					gatewayId: `server:${host}.local:8734`,
					fingerprint: settings.androidPairingFingerprint,
					token,
				})),
			),
		};
		await expect(
			pairAndroidDevice(config, { address, pin }),
		).to.be.rejectedWith("Select the Android gateway to pair through.");
		await expect(
			pairAndroidDevice(config, {
				gatewayId: "server:stale.local:8734",
				address,
				pin,
			}),
		).to.be.rejectedWith(
			"Save the Android gateway, certificate fingerprint, and owner token first.",
		);
		expect(connections).to.deep.equal([]);
	});
});
