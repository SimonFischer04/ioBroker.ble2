// @ts-check

const { expect } = require("chai");
const {
	allowNewDevices,
	deliver,
	getValue,
	NAMESPACE,
	PACKETS,
	sendToAdapter,
	startAdapter,
	stopAdapter,
	waitForValue,
} = require("./helpers");

/** @import { IntegrationTestHarness } from "@iobroker/testing" */

/**
 * Registers the tests for the two inventory views of Device Manager.
 *
 * @param {(name: string, fn: (getHarness: () => IntegrationTestHarness) => void) => void} suite A suite with a fresh harness.
 */
exports.runTests = function (suite) {
	suite("Bridges and Bluetooth devices in Device Manager", (getHarness) => {
		let harness;
		const recorded = Array.from(
			{ length: 10 },
			(_, index) => `a4:c1:38:00:00:0${index}`,
		);
		const recentlyHeard = "a4:c1:38:12:34:56";
		const remote = "127.0.0.1:21874";

		before(async function () {
			this.timeout(60000);
			harness = getHarness();
			for (const [index, address] of recorded.entries()) {
				await harness.objects.setObjectAsync(
					`${NAMESPACE}.${address}`,
					{
						type: "device",
						common: { name: `Recorded device ${index + 1}` },
						native: { address },
					},
				);
			}
			await startAdapter(harness, {
				plugins: "bthome",
				remoteServers: remote,
			});
		});

		after(() => stopAdapter(harness));

		it("keeps the filtered lists and their actions independent", async function () {
			this.timeout(30000);
			await deliver(harness, "radio", [
				{
					address: recentlyHeard,
					rssi: -58,
					data: PACKETS.bthomeThermometer,
				},
			]);
			const send = (command, message = {}) =>
				sendToAdapter(harness, command, message);
			const bridgeInfo = await send("dm:instanceInfo");
			const deviceInfo = await send("dm:devices:instanceInfo");
			expect(bridgeInfo.actions.map(({ id }) => id)).to.deep.equal([
				"addDevice",
			]);
			expect(deviceInfo.apiVersion).to.equal("v3");
			expect(deviceInfo.actions).to.be.undefined;

			const [bridges, firstBatch] = await Promise.all([
				send("dm:loadDevices"),
				send("dm:devices:loadDevices"),
			]);
			expect(bridges.add.map(({ id }) => id)).to.deep.equal([
				"local",
				`server:${remote}`,
				"test.0:radio",
			]);
			expect(firstBatch.total).to.equal(11);
			expect(firstBatch.next).to.have.property("origin");
			const cards = [...firstBatch.add];
			let page = firstBatch;
			while (page.next) {
				page = await send("dm:devices:deviceLoadProgress", page.next);
				cards.push(...page.add);
			}
			expect(cards.map(({ id }) => id).sort()).to.deep.equal(
				[...recorded, recentlyHeard].sort(),
			);
			expect(cards.find(({ id }) => id === recorded[0])).to.include({
				name: "Recorded device 1",
				identifier: recorded[0],
			});
			expect(
				cards.find(({ id }) => id === recentlyHeard).status,
			).to.deep.equal({ rssi: -58 });

			const detail = await send(
				"dm:devices:deviceDetails",
				recentlyHeard,
			);
			expect(detail.schema.items.address.data).to.equal(recentlyHeard);
			expect(detail.schema.items.receivedBy.data).to.match(
				/^test\.0:radio · -58 dBm · \d{4}-/,
			);
			const settings = await send("dm:deviceAction", {
				deviceId: `server:${remote}`,
				actionId: "settings",
			});
			expect(settings.form.data.endpoint).to.equal(remote);
			await send("dm:actionProgress", { origin: settings.origin });
		});
	});

	suite("Last reception in Device Manager", (getHarness) => {
		it("keeps the advertisement time when the RSSI expires", async function () {
			this.timeout(60000);
			const harness = getHarness();
			const address = "a4:c1:38:12:34:56";
			const offline = "a4:c1:38:12:34:57";
			const savedReception = Date.parse("2026-01-01T10:00:00Z");
			await harness.objects.setObjectAsync(`${NAMESPACE}.${offline}`, {
				type: "device",
				common: { name: "Offline device" },
				native: { address: offline },
			});
			await harness.states.setStateAsync(
				`${NAMESPACE}.${offline}.lastSeen`,
				{
					val: savedReception,
					ack: true,
				},
			);
			await harness.states.setStateAsync(`${NAMESPACE}.${offline}.rssi`, {
				val: 0,
				ack: true,
			});
			await startAdapter(harness, {
				plugins: "bthome",
				rssiTimeoutSeconds: 2,
			});
			try {
				const lastSeen = async (id) =>
					(
						await sendToAdapter(
							harness,
							"dm:devices:deviceDetails",
							id,
						)
					).schema.items.lastSeen.data;
				await allowNewDevices(harness);
				await deliver(harness, "radio", [
					{ address, rssi: -58, data: PACKETS.bthomeThermometer },
				]);
				await waitForValue(harness, `${address}.rssi`, -58);
				const beforeExpiry = await lastSeen(address);
				expect(beforeExpiry).to.match(/^\d{4}-\d{2}-\d{2}T/);
				await waitForValue(harness, `${address}.rssi`, 0);
				expect(await lastSeen(address)).to.equal(beforeExpiry);
				expect(
					await getValue(harness, `${address}.lastSeen`),
				).to.be.closeTo(Date.parse(beforeExpiry), 2000);
				expect(await lastSeen(offline)).to.equal(
					new Date(savedReception).toISOString(),
				);
			} finally {
				await stopAdapter(harness);
			}
		});
	});

	suite("Per-device presence tracking in Device Manager", (getHarness) => {
		let harness;
		const legacy = "a4:c1:38:00:00:11";
		const discovered = "a4:c1:38:00:00:22";
		const send = (command, message = {}) =>
			sendToAdapter(harness, `dm:devices:${command}`, message);
		const openPresence = (deviceId) =>
			send("deviceAction", { deviceId, actionId: "presence" });
		const advertise = (address, data = PACKETS.bthomeThermometer) =>
			deliver(harness, "radio", [{ address, data, rssi: -58 }]);

		before(async function () {
			this.timeout(60000);
			harness = getHarness();
			await startAdapter(harness, {
				plugins: "bthome",
				presenceDevices: [
					{ address: "A4C138000011", packets: 1, absenceSeconds: 60 },
				],
			});
		});

		after(() => stopAdapter(harness));

		it("edits legacy and newly discovered devices and applies changes while scanning", async function () {
			this.timeout(30000);
			const settingsId = `${NAMESPACE}.options.presenceSettings`;
			const imported = await harness.objects.getObjectAsync(settingsId);
			expect(imported.native.rules).to.deep.equal([
				{ address: legacy, packets: 1, absenceSeconds: 60 },
			]);
			// A different packet than the next ones: the same packet within a second is a repeat
			await advertise(discovered, PACKETS.bthomeThermometerLowBattery);
			const cards = await send("loadDevices");
			expect(cards.add.map(({ id }) => id)).to.have.members([
				legacy,
				discovered,
			]);
			const existing = await openPresence(legacy);
			expect(existing.form.data).to.deep.equal({
				enabled: true,
				packets: 1,
				absenceSeconds: 60,
			});
			const newRule = await openPresence(discovered);
			expect(newRule.form.data).to.deep.equal({
				enabled: false,
				packets: 3,
				absenceSeconds: 60,
			});
			const saved = await send("actionProgress", {
				origin: newRule.origin,
				data: { enabled: true, packets: 2, absenceSeconds: 4 },
			});
			expect(saved).to.include({ type: "result" });
			expect(saved.result).to.deep.equal({ refresh: "all" });
			expect(await getValue(harness, `${discovered}.present`)).to.be
				.undefined;

			await allowNewDevices(harness);
			await advertise(discovered);
			await waitForValue(harness, `${discovered}.present`, false);
			await advertise(discovered, PACKETS.bthomeThermometerNext);
			await waitForValue(harness, `${discovered}.present`, true);
			await advertise(legacy);
			await waitForValue(harness, `${legacy}.present`, true);
			const disabled = await send("actionProgress", {
				origin: existing.origin,
				data: { enabled: false },
			});
			expect(disabled).to.include({ type: "result" });
			expect(disabled.result).to.deep.equal({ refresh: "all" });
			expect(await getValue(harness, `${legacy}.present`)).to.equal(
				false,
			);
			await advertise(legacy, PACKETS.bthomeThermometerNext);
			await waitForValue(harness, `${legacy}.temperature`, 25.5);
			expect(await getValue(harness, `${legacy}.present`)).to.equal(
				false,
			);
			await waitForValue(harness, `${discovered}.present`, false);

			const settings = await harness.objects.getObjectAsync(settingsId);
			expect(settings.native.rules).to.deep.equal([
				{ address: discovered, packets: 2, absenceSeconds: 4 },
			]);
		});
	});
};
