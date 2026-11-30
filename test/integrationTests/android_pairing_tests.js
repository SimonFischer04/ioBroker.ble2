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
};
