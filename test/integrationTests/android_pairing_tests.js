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
			expect(instance.actions.map(({ id }) => id)).to.deep.equal([
				"addGateway",
			]);

			const entries = [
				{
					endpoint: "127.0.0.1:21870",
					android: true,
					token: "1".repeat(64),
					fingerprint: "a".repeat(64),
				},
				{
					endpoint: "127.0.0.1:21871",
					android: true,
					token: "2".repeat(64),
					fingerprint: "b".repeat(64),
				},
				{ endpoint: "127.0.0.1:21872", android: false },
			];
			for (const entry of entries) {
				const form = await send("instanceAction", {
					actionId: "addGateway",
				});
				expect(form.type).to.equal("form");
				const reply = await send("actionProgress", {
					origin: form.origin,
					data: entry,
				});
				expect(reply).to.include({ type: "result" });
				expect(reply.result).to.deep.equal({ refresh: true });
			}
			const list = await send("loadDevices", {});
			expect(list.total).to.equal(4);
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
			expect(obj.native.remoteServers).to.equal(
				entries.map(({ endpoint }) => endpoint).join("\n"),
			);
			expect(obj.native.androidPairingProfiles).to.be.a("string");
			expect(obj.native.androidPairingProfiles).not.to.include(
				entries[0].token,
			);
			expect(obj.native.androidPairingProfiles).not.to.include(
				entries[1].token,
			);

			const first = scanners[0].id;
			const form = await send("deviceAction", {
				deviceId: first,
				actionId: "settings",
			});
			expect(form.form.data).to.deep.equal({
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
	});
};
