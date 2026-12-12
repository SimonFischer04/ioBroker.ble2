const assert = require("node:assert/strict");
const path = require("node:path");
const { tests } = require("@iobroker/testing");
const { describe, it } = require("mocha");
const { items: tabs } = require("../admin/jsonConfig.json");
const adapterDir = path.join(__dirname, "..");
tests.packageFiles(adapterDir);

describe("Instance settings", () => {
	it("embeds the Device Manager for bridges and Bluetooth devices", () => {
		const managerTabs = Object.values(tabs).filter(({ items }) =>
			Object.values(items).some(({ type }) => type === "deviceManager"),
		);
		assert.deepEqual(
			managerTabs.map(({ label }) => label),
			["Bridges"],
		);
		assert.equal(tabs._bleDevices.label, "Devices");
		assert.equal(
			tabs._bleDevices.items._bleDeviceManager.name,
			"Ble2AdminComponents/Components/BluetoothDevices",
		);
		assert.equal(tabs._androidPairing, undefined);
		for (const key of [
			"localScanner",
			"hciDevice",
			"scanIntervalMinutes",
			"scanWindowSeconds",
			"remoteServers",
			"presenceDevices",
			"pvvxFirmwareUpdate",
			"pvvxFirmwareCheck",
		]) {
			assert.equal(tabs._settings.items[key], undefined);
		}
	});
});
