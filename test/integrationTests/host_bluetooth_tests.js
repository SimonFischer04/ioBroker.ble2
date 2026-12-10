// @ts-check

const { expect } = require("chai");
const { sendToAdapter, startAdapter, stopAdapter } = require("./helpers");

/** @import { IntegrationTestHarness } from "@iobroker/testing" */

const REMOTE_SCANNER = "127.0.0.1:21874";

/**
 * Registers the Device Manager tests for the host scanner.
 *
 * @param {(name: string, fn: (getHarness: () => IntegrationTestHarness) => void) => void} suite - Defines a suite with a fresh harness.
 */
exports.runTests = function (suite) {
	suite("Host Bluetooth in Device Manager", (getHarness) => {
		let harness;

		before(async function () {
			this.timeout(60000);
			harness = getHarness();
			await startAdapter(
				harness,
				{ hciDevice: "2", remoteServers: REMOTE_SCANNER },
				{ TESTING: "true" },
			);
		});

		after(() => stopAdapter(harness));

		it("keeps the host card accessible when disabled and saves its scanner settings", async function () {
			this.timeout(30000);
			const send = (command, message) =>
				sendToAdapter(harness, `dm:${command}`, message);
			const loadHost = async () => {
				const { add } = await send("loadDevices", {});
				expect(add.map(({ id }) => id)).to.deep.equal([
					"local",
					`server:${REMOTE_SCANNER}`,
				]);
				return add[0];
			};
			const edit = () =>
				send("deviceAction", {
					deviceId: "local",
					actionId: "settings",
				});
			const submit = (form, data) =>
				send("actionProgress", { origin: form.origin, data });

			expect((await send("instanceInfo", {})).apiVersion).to.equal("v3");
			expect(await loadHost()).to.include({ enabled: false });
			const initial = await edit();
			expect(initial.form.data).to.deep.equal({
				localScanner: false,
				hciDevice: 2,
				scanIntervalMinutes: 0,
				scanWindowSeconds: 10,
			});
			const detected = await sendToAdapter(harness, "getHCIOptions", {});
			if (detected.length > 0) {
				expect(initial.form.schema.items.hciDevice).to.include({
					type: "select",
				});
				expect(
					initial.form.schema.items.hciDevice.options,
				).to.deep.equal(
					detected.map((option) => ({
						...option,
						value: Number(option.value),
					})),
				);
			} else {
				expect(initial.form.schema.items.hciDevice).to.include({
					type: "text",
				});
			}

			const settings = {
				localScanner: true,
				hciDevice: "7",
				scanIntervalMinutes: 2,
				scanWindowSeconds: 35,
			};
			const invalid = await submit(initial, {
				...settings,
				scanWindowSeconds: 120,
			});
			expect(invalid).to.include({
				type: "message",
				message:
					"Use whole numbers and a scan duration shorter than the scan interval.",
			});
			expect(
				(await send("actionProgress", { origin: invalid.origin }))
					.result,
			).to.deep.equal({ refresh: "none" });
			expect(
				(await harness.getAdapterConfig()).native.localScanner,
			).to.equal(false);

			expect((await submit(await edit(), settings)).result).to.deep.equal(
				{ refresh: "all" },
			);
			expect(await loadHost()).to.include({ enabled: true });

			const toggled = await send("deviceAction", {
				deviceId: "local",
				actionId: "enable/disable",
			});
			expect(toggled.result).to.deep.equal({ refresh: "all" });
			expect(await loadHost()).to.include({ enabled: false });
			const disabled = await edit();
			expect(disabled.form.data).to.deep.equal({
				...settings,
				localScanner: false,
				hciDevice: 7,
			});
			await submit(disabled, undefined);

			const remove = await send("deviceAction", {
				deviceId: "local",
				actionId: "remove",
			});
			expect(remove.type).to.equal("confirm");
			const removed = await send("actionProgress", {
				origin: remove.origin,
				confirm: true,
			});
			expect(removed.result).to.deep.equal({ refresh: "all" });
			expect(
				(await send("loadDevices", {})).add.map(({ id }) => id),
			).to.deep.equal([`server:${REMOTE_SCANNER}`]);

			const choose = await send("instanceAction", {
				actionId: "addDevice",
			});
			expect(choose.type).to.equal("form");
			const host = await submit(choose, { deviceType: "local" });
			expect(host.form.title).to.equal("Host Bluetooth");
			expect(host.form.ignoreApplyDisabled).to.equal(true);
			expect(host.form.data).to.deep.equal({ ...settings, hciDevice: 7 });
			expect((await submit(host, host.form.data)).result).to.deep.equal({
				refresh: true,
			});
			expect(await loadHost()).to.include({ enabled: true });
		});
	});
};
