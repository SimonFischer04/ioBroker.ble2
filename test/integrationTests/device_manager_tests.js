// @ts-check

const { expect } = require("chai");
const {
	deliver,
	NAMESPACE,
	PACKETS,
	sendToAdapter,
	startAdapter,
	stopAdapter,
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
};
