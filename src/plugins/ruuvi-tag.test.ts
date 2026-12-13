import type RuuviModule = require("./ruuvi-tag");
import { expect } from "chai";
import * as proxyquireModule from "proxyquire";
import { createGlobalMock } from "../../test/mocks/global";
import type { PeripheralInfo } from "../lib/scanProcessInterface";

const plugin = proxyquireModule.noPreserveCache()<typeof RuuviModule>(
	"./ruuvi-tag",
	{ "../lib/global": createGlobalMock({}) },
);

/**
 * A data format 5 advertisement, the test vector of the Ruuvi documentation with another
 * measurement sequence number
 *
 * @param sequence The measurement sequence number as 4 hex chars
 * @param address MAC address of the tag
 */
function measurement(
	sequence: string,
	address = "cb:b8:33:4c:88:4f",
): PeripheralInfo {
	return {
		address,
		advertisement: {
			manufacturerData: Buffer.from(
				`99040512fc5394c37c0004fffc040cac3642${sequence}cbb8334c884f`,
				"hex",
			),
		},
	} as PeripheralInfo;
}

describe("ruuvi-tag plugin => measurement sequence number", () => {
	it("skips the repeats of a measurement and accepts the next one", () => {
		const first = measurement("00cd");
		expect(plugin.isHandling(first)).to.be.true;
		expect(plugin.getValues(plugin.createContext(first))).to.include({
			temperature: 24.3,
		});
		// isHandling does not count as having seen the packet
		expect(plugin.isHandling(first)).to.be.true;
		expect(plugin.createContext(first)).to.be.undefined;
		expect(plugin.createContext(measurement("00cc"))).to.be.undefined;
		expect(plugin.createContext(measurement("00ce"))).to.exist;
	});

	it("passes every packet without a sequence number", () => {
		const unknown = measurement("ffff", "cb:b8:33:4c:88:50");
		expect(plugin.createContext(unknown)).to.exist;
		expect(plugin.createContext(unknown)).to.exist;
	});
});
