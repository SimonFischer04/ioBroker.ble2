import { expect } from "chai";
import { PacketCounters, REPEAT_WINDOW_MS } from "./packet-counter";

describe("plugins/lib/packet-counter => PacketCounters", () => {
	it("skips repeats and older packets, accepts newer ones", () => {
		const counters = new PacketCounters(8);
		expect(counters.isOldOrRepeated("a", 20, 0)).to.be.false;
		expect(counters.isOldOrRepeated("a", 20, 100)).to.be.true;
		expect(counters.isOldOrRepeated("a", 19, 200)).to.be.true;
		expect(counters.isOldOrRepeated("a", 21, 300)).to.be.false;
		// Up to 63 ahead is newer, more is taken as older
		expect(counters.isOldOrRepeated("a", 21 + 63, 400)).to.be.false;
		expect(counters.isOldOrRepeated("a", (84 + 64) % 256, 500)).to.be.true;
	});

	it("rolls over to 0", () => {
		const counters = new PacketCounters(8);
		counters.isOldOrRepeated("a", 254, 0);
		expect(counters.isOldOrRepeated("a", 1, 100)).to.be.false;
		const wide = new PacketCounters(16);
		wide.isOldOrRepeated("a", 65535, 0);
		expect(wide.isOldOrRepeated("a", 2, 100)).to.be.false;
		expect(wide.isOldOrRepeated("a", 65535, 200)).to.be.true;
	});

	it("accepts any counter after the window, e.g. after a restart", () => {
		const counters = new PacketCounters(8);
		counters.isOldOrRepeated("a", 80, 0);
		expect(counters.isOldOrRepeated("a", 80, REPEAT_WINDOW_MS)).to.be.true;
		// The window counts from the last accepted packet
		expect(counters.isOldOrRepeated("a", 0, REPEAT_WINDOW_MS + 1)).to.be
			.false;
	});

	it("keeps devices apart and forgets them on clear", () => {
		const counters = new PacketCounters(8);
		counters.isOldOrRepeated("a", 5, 0);
		expect(counters.isOldOrRepeated("b", 5, 10)).to.be.false;
		counters.clear();
		expect(counters.isOldOrRepeated("a", 5, 20)).to.be.false;
	});
});
