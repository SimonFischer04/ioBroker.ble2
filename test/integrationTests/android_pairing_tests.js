// @ts-check

const { expect } = require("chai");
const {
	sendToAdapter,
	startAdapter,
	stopAdapter,
	waitForValue,
} = require("./helpers");

/** @import { IntegrationTestHarness } from "@iobroker/testing" */

/**
 * Registers the Admin message flow for Android pairing.
 *
 * @param {(name: string, fn: (getHarness: () => IntegrationTestHarness) => void) => void} suite - Defines a suite with a fresh harness.
 */
exports.runTests = function (suite) {
	suite("Android scanner pairing from Admin", (getHarness) => {
		let harness;

		before(async function () {
			this.timeout(60000);
			harness = getHarness();
			await startAdapter(harness, { remoteServers: "127.0.0.1" });
		});

		after(() => stopAdapter(harness));

		it("lists the scanner and reports missing gateway credentials in the pairing status", async function () {
			this.timeout(10000);
			expect(
				await sendToAdapter(harness, "getAndroidPairingGateways", {}),
			).to.deep.equal([
				{ label: "127.0.0.1:8734", value: "server:127.0.0.1:8734" },
			]);
			expect(
				await sendToAdapter(harness, "pairAndroidDevice", {
					address: "a4:c1:38:12:34:56",
					pin: "001234",
				}),
			).to.deep.equal({ result: "Pairing started." });
			await waitForValue(
				harness,
				"info.androidPairing",
				"Save the Android gateway, certificate fingerprint, and owner token first.",
			);
		});
	});

	suite("Gateways in Device Manager", (getHarness) => {
		let harness;

		before(async function () {
			this.timeout(60000);
			harness = getHarness();
			await startAdapter(harness);
		});

		after(() => stopAdapter(harness));

		it("adds separate Android gateways and a regular scanner with protected credentials", async function () {
			this.timeout(30000);
			const send = (command, message) =>
				sendToAdapter(harness, `dm:${command}`, message);
			const instance = await send("instanceInfo", {});
			expect(instance.apiVersion).to.equal("v3");
			expect(
				instance.actions.map(({ id, title }) => [id, title]),
			).to.deep.equal([["addDevice", "Add device"]]);

			const entries = [
				{
					endpoint: "127.0.0.1:21870",
					android: true,
					token: "1".repeat(64),
					fingerprint: "a".repeat(64),
				},
				{
					endpoint: "127.0.0.2:8734",
					android: true,
					token: "2".repeat(64),
					fingerprint: "b".repeat(64),
					fromApp: true,
				},
				{ endpoint: "127.0.0.1:21872", android: false },
			];
			for (const entry of entries) {
				const choose = await send("instanceAction", {
					actionId: "addDevice",
				});
				expect(choose.type).to.equal("form");
				expect(
					choose.form.schema.items.deviceType.options,
				).to.deep.equal([
					{ value: "local", label: "Host Bluetooth adapter" },
					{ value: "remote", label: "Remote gateway" },
				]);
				const form = await send("actionProgress", {
					origin: choose.origin,
					data: { deviceType: "remote" },
				});
				expect(form.type).to.equal("form");
				expect(form.form.title).to.equal("Add remote gateway");
				expect(form.form.schema.items.androidSetup.type).to.equal(
					"password",
				);
				const reply = await send("actionProgress", {
					origin: form.origin,
					data: entry.fromApp
						? {
								androidSetup: JSON.stringify({
									format: "ble-proxy-setup/1",
									scanner: entry.endpoint,
									fingerprint: entry.fingerprint,
									token: entry.token,
								}),
							}
						: entry,
				});
				expect(reply).to.include({ type: "result" });
				expect(reply.result).to.deep.equal({ refresh: true });
			}
			const list = await send("loadDevices", {});
			expect(list.total).to.equal(4);
			const { result: topology } = await sendToAdapter(
				harness,
				"getBluetoothTopology",
				{},
			);
			expect(topology.bridges).to.deep.equal(
				entries.map(({ endpoint, android }) => ({
					id: `server:${endpoint}`,
					endpoint,
					kind: android ? "android" : "server",
					connected: false,
				})),
			);
			const scanners = list.add.filter(({ id }) => id !== "local");
			expect(
				scanners.map(({ id, actions }) => [
					id,
					actions.map((action) => action.id),
				]),
			).to.deep.equal(
				entries.map(({ endpoint, android }) => [
					`server:${endpoint}`,
					android
						? ["settings", "remove", "pair"]
						: ["settings", "remove"],
				]),
			);
			const obj = await harness.objects.getObjectAsync(
				"system.adapter.ble2.0",
			);
			expect(obj.native.remoteServers).to.equal("");
			const settings = await harness.objects.getObjectAsync(
				"ble2.0.options.gatewaySettings",
			);
			expect(settings.native.settings).to.be.a("string");
			for (const { token } of entries.filter((entry) => entry.android)) {
				expect(settings.native.settings).not.to.include(token);
				expect(obj.native.androidPairingProfiles).not.to.include(token);
			}

			const first = scanners[0].id;
			const form = await send("deviceAction", {
				deviceId: first,
				actionId: "settings",
			});
			expect(form.form.data).to.deep.equal({
				androidSetup: "",
				endpoint: entries[0].endpoint,
				android: true,
				fingerprint: entries[0].fingerprint,
				token: "",
			});
			await send("actionProgress", { origin: form.origin });
			const remove = await send("deviceAction", {
				deviceId: first,
				actionId: "remove",
			});
			expect(remove.type).to.equal("confirm");
			const reply = await send("actionProgress", {
				origin: remove.origin,
				confirm: true,
			});
			expect(reply.result).to.deep.equal({ refresh: "all" });
			expect(
				(await send("loadDevices", {})).add.map(({ id }) => id),
			).to.deep.equal(
				list.add.map(({ id }) => id).filter((id) => id !== first),
			);
		});

		it("rejects incomplete setup text and the Android pairing port", async function () {
			this.timeout(10000);
			const send = (command, message) =>
				sendToAdapter(harness, `dm:${command}`, message);
			await send("instanceInfo", {});
			for (const { data, message } of [
				{
					data: { androidSetup: '{"format":"ble-proxy-setup/1"}' },
					message:
						"Copy the gateway setup in the Android app and paste the complete value.",
				},
				{
					data: { endpoint: "192.168.1.42:8735", android: true },
					message:
						"Use the Remote scanner address on port 8734. The adapter uses port 8735 separately for secure pairing.",
				},
			]) {
				const choose = await send("instanceAction", {
					actionId: "addDevice",
				});
				const form = await send("actionProgress", {
					origin: choose.origin,
					data: { deviceType: "remote" },
				});
				const error = await send("actionProgress", {
					origin: form.origin,
					data,
				});
				expect(error).to.include({ type: "message", message });
				const result = await send("actionProgress", {
					origin: error.origin,
				});
				expect(result.result).to.deep.equal({ refresh: false });
			}
		});
	});
};
