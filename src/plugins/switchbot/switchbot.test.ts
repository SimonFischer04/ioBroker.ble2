import { expect } from "chai";
import type { PeripheralInfo } from "../../lib/scanProcessInterface";
import plugin = require(".");

function peripheral(
	uuid: string,
	service: string,
	manufacturer?: string,
): PeripheralInfo {
	return {
		advertisement: {
			serviceData: [{ uuid, data: Buffer.from(service, "hex") }],
			manufacturerData: manufacturer
				? Buffer.from(manufacturer, "hex")
				: undefined,
		},
	} as PeripheralInfo;
}

describe("SwitchBot Meter advertisements", () => {
	it("reads the original Meter service data and masks display flags", () => {
		const p = peripheral("0d00", "5400e40005af");
		expect(plugin.isHandling(p)).to.be.true;
		const context = plugin.createContext(p)!;
		expect(plugin.getValues(context)).to.deep.equal({
			battery: 100,
			temperature: -5,
			humidity: 47,
		});
		expect(
			plugin.defineObjects(context)!.states.map(({ id }) => id),
		).to.have.members(["battery", "temperature", "humidity"]);
	});

	it("pairs Meter Plus service battery data with manufacturer measurements", () => {
		const p = peripheral("fd3d", "690063", "69091122334455660000079638");
		expect(plugin.createContext(p)).to.deep.equal({
			battery: 99,
			temperature: 22.7,
			humidity: 56,
		});
	});

	it("reads a packet with only the manufacturer data once the service data identified a meter", () => {
		const address = "aa:bb:cc:00:00:01";
		const climate = {
			advertisement: {
				serviceData: [],
				manufacturerData: Buffer.from(
					"69091122334455660000079638",
					"hex",
				),
			},
			address,
		} as unknown as PeripheralInfo;
		// The model is unknown before the service data arrived
		expect(plugin.isHandling(climate)).to.be.false;

		const service = {
			...peripheral("fd3d", "690063"),
			address,
		};
		expect(plugin.createContext(service)).to.deep.equal({ battery: 99 });

		expect(plugin.isHandling(climate)).to.be.true;
		// The battery is not in the manufacturer data and not carried over
		expect(plugin.createContext(climate)).to.deep.equal({
			temperature: 22.7,
			humidity: 56,
		});
	});

	it("does not read the manufacturer data of a device that is no meter", () => {
		const address = "aa:bb:cc:00:00:02";
		const meter = {
			...peripheral("fd3d", "690063"),
			address,
		};
		const bot = {
			...peripheral("fd3d", "48d064"),
			address,
		};
		const climate = {
			advertisement: {
				manufacturerData: Buffer.from(
					"69091122334455660000079638",
					"hex",
				),
			},
			address,
		} as unknown as PeripheralInfo;
		plugin.createContext(meter);
		plugin.isHandling(bot);
		expect(plugin.isHandling(climate)).to.be.false;
	});

	it("includes SwitchBot manufacturer data in the scan filter", () => {
		expect(plugin.manufacturerIds).to.deep.equal([0x0969]);
	});

	it("ignores non-meter models and incomplete service headers", () => {
		expect(plugin.isHandling(peripheral("fd3d", "630064048b44"))).to.be
			.false;
		expect(plugin.isHandling(peripheral("fd3d", "54"))).to.be.false;
	});
});
