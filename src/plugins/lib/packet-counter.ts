/** Repeats of one packet arrive within this time, see PacketCounters */
export const REPEAT_WINDOW_MS = 4000;
/** Most devices whose last counter is remembered */
const MAX_DEVICES = 4096;

/**
 * Recognises repeated and older packets by the counter a protocol puts into each packet, e.g. the
 * BTHome packet ID, the MiBeacon frame counter or the RuuviTag measurement sequence number.
 *
 * Devices send each packet several times so it arrives more reliably, and give new data a new
 * counter value. This follows Home Assistant's BTHome parser (bthome-ble,
 * BTHomeBluetoothDeviceData._skip_old_or_duplicated_advertisement), for every protocol with a
 * counter:
 * - within REPEAT_WINDOW_MS of the last accepted packet, only a newer counter is accepted, so a copy
 *   a proxy delivers late does not bring an old value back. Newer means up to a quarter of the
 *   counter range ahead (63 for 8 bits, as there), the counter rolls over to 0.
 * - after that, any counter is accepted. A device that restarts begins again at a low value.
 */
export class PacketCounters {
	/**
	 * @param bits Size of the counter: 8 or 16 bits
	 * @param windowMs Repeats of one packet arrive within this time
	 */
	public constructor(
		bits: 8 | 16,
		private readonly windowMs: number = REPEAT_WINDOW_MS,
	) {
		this.range = 2 ** bits;
		this.maxStep = this.range / 4 - 1;
	}

	private readonly range: number;
	private readonly maxStep: number;
	/** The counter and time of the last accepted packet, by device, least recent first */
	private readonly devices = new Map<
		string,
		{ counter: number; at: number }
	>();

	/**
	 * Whether the packet repeats an accepted one or is older. Remembers it if not.
	 *
	 * @param device Identifies the device, e.g. its MAC address
	 * @param counter The counter in the received packet
	 * @param now Current time in ms
	 */
	public isOldOrRepeated(
		device: string,
		counter: number,
		now: number = Date.now(),
	): boolean {
		const last = this.devices.get(device);
		if (last && now - last.at <= this.windowMs) {
			const step = (counter - last.counter + this.range) % this.range;
			if (step === 0 || step > this.maxStep) {
				return true;
			}
		}
		this.devices.delete(device);
		this.devices.set(device, { counter, at: now });
		if (this.devices.size > MAX_DEVICES) {
			const oldest = this.devices.keys().next();
			if (!oldest.done) {
				this.devices.delete(oldest.value);
			}
		}
		return false;
	}

	/** Forgets all devices */
	public clear(): void {
		this.devices.clear();
	}
}
