import { expect } from "chai";
import type { AdvertisementData, PeripheralInfo } from "./advertisement";
import { AdvertisementMerger } from "./advertisement-merger";

const ADDRESS = "a4:c1:38:12:34:56";

/**
 * Builds a received packet
 *
 * @param advertisement The decoded AD structures
 * @param address MAC address of the device
 */
function packet(
	advertisement: AdvertisementData,
	address = ADDRESS,
): PeripheralInfo {
	const id = address.replace(/:/g, "");
	return {
		id,
		uuid: id,
		address,
		addressType: "public",
		advertisement,
		rssi: -70,
		gatewayId: "esphome.0:proxy",
	};
}

/**
 * A measurement as a BTHome thermometer sends it, without a name
 *
 * @param hex The BTHome payload of the service data
 */
function measurement(hex = "4000a5016402c40903bf13"): AdvertisementData {
	return {
		serviceUuids: [],
		serviceData: [{ uuid: "fcd2", data: Buffer.from(hex, "hex") }],
	};
}

/** The scan response of the same thermometer */
const scanResponse: AdvertisementData = {
	localName: "ATC_123456",
	txPowerLevel: 0,
	serviceUuids: ["fcd2"],
	serviceData: [],
};

describe("lib/advertisement-merger => AdvertisementMerger", () => {
	it("passes a packet unchanged while nothing is known about the device", () => {
		const merger = new AdvertisementMerger();
		const first = packet(measurement());
		expect(merger.merge(first, 0)).to.equal(first);
	});

	it("adds the name, transmit power and services of the scan response to later packets", () => {
		const merger = new AdvertisementMerger();
		merger.merge(packet(measurement()), 0);
		merger.merge(packet(scanResponse), 100);

		const next = packet(measurement("4000a6016402f609032413"));
		const merged = merger.merge(next, 200);
		expect(merged.advertisement.localName).to.equal("ATC_123456");
		expect(merged.advertisement.txPowerLevel).to.equal(0);
		expect(merged.advertisement.serviceUuids).to.deep.equal(["fcd2"]);
		// The measurement is the one of this packet
		expect(merged.advertisement.serviceData).to.equal(
			next.advertisement.serviceData,
		);
		// The received packet is not changed
		expect(next.advertisement.localName).to.equal(undefined);
	});

	it("never copies service or manufacturer data from an earlier packet", () => {
		const merger = new AdvertisementMerger();
		merger.merge(
			packet({
				...measurement(),
				manufacturerData: Buffer.from("4c0002", "hex"),
			}),
			0,
		);
		const merged = merger.merge(packet(scanResponse), 100);
		expect(merged.advertisement.serviceData).to.deep.equal([]);
		expect(merged.advertisement.manufacturerData).to.equal(undefined);
	});

	it("keeps the longest name, as Home Assistant does", () => {
		const merger = new AdvertisementMerger();
		// The advertisement carries the shortened name, the scan response the complete one
		merger.merge(packet({ ...measurement(), localName: "ATC" }), 0);
		expect(
			merger.merge(packet(scanResponse), 100).advertisement.localName,
		).to.equal("ATC_123456");
		const next = merger.merge(
			packet({ ...measurement(), localName: "ATC" }),
			200,
		);
		expect(next.advertisement.localName).to.equal("ATC_123456");
		// A longer new name replaces it
		merger.merge(packet({ localName: "Thermometer Kitchen" }), 300);
		expect(
			merger.merge(packet(measurement()), 400).advertisement.localName,
		).to.equal("Thermometer Kitchen");
	});

	it("takes the newest transmit power", () => {
		const merger = new AdvertisementMerger();
		merger.merge(packet(scanResponse), 0);
		const changed = merger.merge(
			packet({ ...scanResponse, txPowerLevel: 4 }),
			100,
		);
		expect(changed.advertisement.txPowerLevel).to.equal(4);
		expect(
			merger.merge(packet(measurement()), 200).advertisement.txPowerLevel,
		).to.equal(4);
	});

	it("combines the service UUIDs of advertisement and scan response", () => {
		const merger = new AdvertisementMerger();
		merger.merge(packet({ serviceUuids: ["181a"] }), 0);
		const merged = merger.merge(packet({ serviceUuids: ["fe95"] }), 100);
		expect(merged.advertisement.serviceUuids).to.deep.equal([
			"fe95",
			"181a",
		]);
	});

	it("keeps the devices apart", () => {
		const merger = new AdvertisementMerger();
		merger.merge(packet(scanResponse), 0);
		const other = merger.merge(
			packet(measurement(), "a4:c1:38:00:00:01"),
			100,
		);
		expect(other.advertisement.localName).to.equal(undefined);
	});

	it("forgets a device that was not seen for too long", () => {
		const merger = new AdvertisementMerger(1000);
		merger.merge(packet(scanResponse), 0);
		expect(
			merger.merge(packet(measurement()), 1000).advertisement.localName,
		).to.equal("ATC_123456");
		// Every packet counts as a sign of life, not only the scan response
		expect(
			merger.merge(packet(measurement()), 2000).advertisement.localName,
		).to.equal("ATC_123456");
		expect(
			merger.merge(packet(measurement()), 3001).advertisement.localName,
		).to.equal(undefined);
	});

	it("forgets the least recently seen device beyond the limit", () => {
		const merger = new AdvertisementMerger(60_000, 2);
		const a = "aa:00:00:00:00:01";
		const b = "aa:00:00:00:00:02";
		const c = "aa:00:00:00:00:03";
		merger.merge(packet({ localName: "A" }, a), 0);
		merger.merge(packet({ localName: "B" }, b), 1);
		// A was seen again, so B is now the oldest
		merger.merge(packet({}, a), 2);
		merger.merge(packet({ localName: "C" }, c), 3);

		expect(merger.merge(packet({}, a), 4).advertisement.localName).to.equal(
			"A",
		);
		expect(merger.merge(packet({}, b), 5).advertisement.localName).to.equal(
			undefined,
		);
	});
});
