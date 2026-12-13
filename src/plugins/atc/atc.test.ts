import { expect } from "chai";
import type { PeripheralInfo } from "../../lib/scanProcessInterface";
import plugin = require(".");

function packet(hex: string, address = "a4:c1:38:12:34:56"): PeripheralInfo {
	return {
		address,
		advertisement: {
			serviceData: [{ uuid: "181a", data: Buffer.from(hex, "hex") }],
		},
	} as PeripheralInfo;
}

describe("ATC1441 and PVVX custom advertisements", () => {
	it("reads a signed ATC1441 temperature and the big-endian battery voltage", () => {
		// Frame counter 0x28, lower than the one of the PVVX packet of the same address below
		const peripheral = packet("a4c138123456ffe73e640bc228");
		expect(plugin.isHandling(peripheral)).to.be.true;
		expect(plugin.createContext(peripheral)).to.deep.equal({
			temperature: -2.5,
			humidity: 62,
			battery: 100,
			batteryVoltage: 3.01,
		});
	});

	it("reads higher-resolution PVVX data and the little-endian battery voltage", () => {
		const reading = plugin.createContext(
			packet("56341238c1a4290aca16a90b582b01"),
		)!;
		expect(reading).to.deep.equal({
			temperature: 26.01,
			humidity: 58.34,
			battery: 88,
			batteryVoltage: 2.985,
		});
		expect(
			plugin.defineObjects(reading)?.states.map(({ id }) => id),
		).to.have.members([
			"temperature",
			"humidity",
			"battery",
			"batteryVoltage",
		]);
	});

	it("leaves unrelated and truncated Environmental Sensing frames to the default decoder", () => {
		expect(
			plugin.isHandling(
				packet("a4c138123456ffe73e640bc238", "aa:bb:cc:dd:ee:ff"),
			),
		).to.be.false;
		expect(plugin.isHandling(packet("a4c138123456ffe73e640bc2"))).to.be
			.false;
		expect(plugin.isHandling(packet("a4c138123456ffe7ff640bc238"))).to.be
			.false;
	});
});

describe("ATC1441 and PVVX frame counter", () => {
	it("skips the repeats of an ATC1441 frame and accepts the next counter", () => {
		const address = "a4:c1:38:00:00:31";
		const frame = (counter: string): PeripheralInfo =>
			packet(`a4c138000031ffe73e640bc2${counter}`, address);
		expect(plugin.isHandling(frame("38"))).to.be.true;
		expect(plugin.createContext(frame("38"))).to.exist;
		// isHandling does not count as having seen the packet
		expect(plugin.isHandling(frame("38"))).to.be.true;
		expect(plugin.createContext(frame("38"))).to.be.undefined;
		expect(plugin.createContext(frame("39"))).to.exist;
	});

	it("uses byte 13 of the PVVX custom format", () => {
		const address = "a4:c1:38:12:34:57";
		const frame = (counter: string): PeripheralInfo =>
			packet(`57341238c1a4290aca16a90b58${counter}01`, address);
		expect(plugin.createContext(frame("2b"))).to.exist;
		expect(plugin.createContext(frame("2b"))).to.be.undefined;
		expect(plugin.createContext(frame("2c"))).to.exist;
	});
});
