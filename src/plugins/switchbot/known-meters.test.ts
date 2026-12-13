import { expect } from "chai";
import { KnownMeters } from "./known-meters";

describe("SwitchBot => KnownMeters", () => {
	it("knows a meter until it was not seen for too long", () => {
		const meters = new KnownMeters(1000);
		expect(meters.has("aa:00:00:00:00:01", 0)).to.be.false;
		meters.remember("aa:00:00:00:00:01", 0);
		expect(meters.has("aa:00:00:00:00:01", 1000)).to.be.true;
		expect(meters.has("aa:00:00:00:00:01", 1001)).to.be.false;
	});

	it("forgets a device that identified itself as something else", () => {
		const meters = new KnownMeters();
		meters.remember("aa:00:00:00:00:01", 0);
		meters.forget("aa:00:00:00:00:01");
		expect(meters.has("aa:00:00:00:00:01", 0)).to.be.false;
	});

	it("forgets the least recently seen meter beyond the limit", () => {
		const meters = new KnownMeters(60_000, 2);
		meters.remember("aa:00:00:00:00:01", 0);
		meters.remember("aa:00:00:00:00:02", 1);
		meters.remember("aa:00:00:00:00:01", 2);
		meters.remember("aa:00:00:00:00:03", 3);
		expect(meters.has("aa:00:00:00:00:01", 4)).to.be.true;
		expect(meters.has("aa:00:00:00:00:02", 4)).to.be.false;
		expect(meters.has("aa:00:00:00:00:03", 4)).to.be.true;
	});
});
