/** How long a meter is remembered after its last service data */
const DEFAULT_MAX_AGE_MS = 10 * 60_000;
/** Most meters remembered at the same time */
const DEFAULT_MAX_METERS = 1024;

/**
 * Remembers which devices identified themselves as a SwitchBot meter in their service data.
 *
 * A meter sends its model and battery in the service data and, on newer models, temperature
 * and humidity only in the manufacturer data. Both are in different packets (advertisement and
 * scan response). The local controller combines them, a Bluetooth proxy may deliver them
 * separately. With this, a packet with only the manufacturer data can still be read.
 */
export class KnownMeters {
	/**
	 * @param maxAgeMs How long a meter is remembered after its last service data
	 * @param maxMeters Most meters remembered at the same time
	 */
	public constructor(
		private readonly maxAgeMs: number = DEFAULT_MAX_AGE_MS,
		private readonly maxMeters: number = DEFAULT_MAX_METERS,
	) {}

	/** When each meter last sent its service data, by MAC address, oldest first */
	private readonly meters = new Map<string, number>();

	/**
	 * Records that the service data of a device identified it as a meter
	 *
	 * @param address MAC address of the device
	 * @param now Current time in ms
	 */
	public remember(address: string, now: number = Date.now()): void {
		this.meters.delete(address);
		this.meters.set(address, now);
		for (const [oldest, seen] of this.meters) {
			if (
				this.meters.size <= this.maxMeters &&
				now - seen <= this.maxAgeMs
			) {
				break;
			}
			this.meters.delete(oldest);
		}
	}

	/**
	 * Records that the service data of a device identified it as something else
	 *
	 * @param address MAC address of the device
	 */
	public forget(address: string): void {
		this.meters.delete(address);
	}

	/**
	 * Whether the device recently identified itself as a meter
	 *
	 * @param address MAC address of the device
	 * @param now Current time in ms
	 */
	public has(address: string, now: number = Date.now()): boolean {
		const seen = this.meters.get(address);
		return seen !== undefined && now - seen <= this.maxAgeMs;
	}
}
