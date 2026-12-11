import { GatewayError } from "../lib/gateway-error";
import type {
	GattCharacteristicInfo,
	GattServiceInfo,
} from "../lib/gateway-protocol";
import { normalizeUuid } from "../lib/uuid";
import type { GattLink } from "./gatt-link";

/** Client Characteristic Configuration Descriptor: switches notifications and indications on */
const CCCD_UUID = "00002902-0000-1000-8000-00805f9b34fb";
const PROPERTY_NOTIFY = 0x10;
const PROPERTY_INDICATE = 0x20;
/** CCCD values, little endian: bit 0 notifications, bit 1 indications */
const CCCD_NOTIFY = Buffer.from([0x01, 0x00]);
const CCCD_INDICATE = Buffer.from([0x02, 0x00]);

/**
 * The use of a link by one job, from connecting to disconnecting. Works with UUIDs instead of
 * handles and does not tell which gateway the connection goes through.
 */
export class GattSession {
	/** @param link The open link the session uses and closes */
	public constructor(private readonly link: GattLink) {
		this.address = link.address;
		this.gatewayId = link.gatewayId;
		this.mtu = link.mtu;
		link.onDisconnect(() => {
			this._closed = true;
		});
	}

	public readonly address: string;
	public readonly gatewayId: string;
	public readonly mtu: number;

	private _closed = false;
	private disconnected = false;
	private services: Promise<GattServiceInfo[]> | undefined;

	/** Whether the session can still be used */
	public get closed(): boolean {
		return this._closed;
	}

	private ensureOpen(): void {
		if (this._closed) {
			throw new GatewayError(
				"NOT_CONNECTED",
				`The connection to ${this.address} is closed`,
			);
		}
	}

	/** The services of the device. Fetched once per session. */
	public async getServices(): Promise<GattServiceInfo[]> {
		this.ensureOpen();
		if (!this.services) {
			this.services = this.link.getServices();
			// A failed attempt may be repeated
			this.services.catch(() => {
				this.services = undefined;
			});
		}
		return this.services;
	}

	private async findCharacteristic(
		service: string,
		characteristic: string,
	): Promise<GattCharacteristicInfo> {
		this.ensureOpen();
		const serviceUuid = normalizeUuid(service);
		const characteristicUuid = normalizeUuid(characteristic);
		if (!serviceUuid) {
			throw new GatewayError(
				"INVALID_PAYLOAD",
				`"${String(service)}" is not a UUID`,
			);
		}
		if (!characteristicUuid) {
			throw new GatewayError(
				"INVALID_PAYLOAD",
				`"${String(characteristic)}" is not a UUID`,
			);
		}
		const services = await this.getServices();
		const found = services
			.find((s) => s.uuid === serviceUuid)
			?.characteristics.find((c) => c.uuid === characteristicUuid);
		if (!found) {
			throw new GatewayError(
				"GATT_ERROR",
				`Characteristic ${characteristicUuid} of service ${serviceUuid} not found`,
			);
		}
		return found;
	}

	/**
	 * Reads the value of a characteristic
	 *
	 * @param service UUID of the service
	 * @param characteristic UUID of the characteristic
	 */
	public async read(
		service: string,
		characteristic: string,
	): Promise<Buffer> {
		const { handle } = await this.findCharacteristic(
			service,
			characteristic,
		);
		this.ensureOpen();
		return this.link.read(handle);
	}

	/**
	 * Writes the value to a characteristic
	 *
	 * @param service UUID of the service
	 * @param characteristic UUID of the characteristic
	 * @param data The value to write
	 * @param withResponse Whether the device must confirm the write
	 */
	public async write(
		service: string,
		characteristic: string,
		data: Buffer,
		withResponse: boolean = true,
	): Promise<void> {
		const { handle } = await this.findCharacteristic(
			service,
			characteristic,
		);
		this.ensureOpen();
		return this.link.write(handle, data, withResponse);
	}

	/**
	 * Writes the values to a characteristic in this order and reads it afterwards if readAfter is set.
	 * Only works through gateways with the feature "writeSequence".
	 *
	 * @param service UUID of the service
	 * @param characteristic UUID of the characteristic
	 * @param data The values to write, in this order
	 * @param withResponse Whether the device must confirm each write
	 * @param readAfter Whether the characteristic is read after the last write
	 * @returns The value read, undefined without readAfter
	 */
	public async writeSequence(
		service: string,
		characteristic: string,
		data: Buffer[],
		withResponse: boolean,
		readAfter: boolean,
	): Promise<Buffer | undefined> {
		const { handle } = await this.findCharacteristic(
			service,
			characteristic,
		);
		this.ensureOpen();
		return this.link.writeSequence(handle, data, withResponse, readAfter);
	}

	/**
	 * Enables notifications of a characteristic, or indications if it only has those: the gateway
	 * delivers them, and the CCCD of the device is switched on, if the characteristic has one
	 *
	 * @param service UUID of the service
	 * @param characteristic UUID of the characteristic
	 * @param listener Called with the value of every notification
	 */
	public async subscribe(
		service: string,
		characteristic: string,
		listener: (data: Buffer) => void,
	): Promise<void> {
		const { handle, properties, descriptors } =
			await this.findCharacteristic(service, characteristic);
		this.ensureOpen();
		// The listener only gets notifications while the subscription stands: a failed CCCD write ends it
		let active = true;
		await this.link.subscribe(handle, (data) => {
			if (active) {
				listener(data);
			}
		});
		const cccd = descriptors.find(({ uuid }) => uuid === CCCD_UUID);
		const value =
			properties & PROPERTY_NOTIFY
				? CCCD_NOTIFY
				: properties & PROPERTY_INDICATE
					? CCCD_INDICATE
					: undefined;
		if (cccd && value) {
			try {
				this.ensureOpen();
				await this.link.writeDescriptor(cccd.handle, value);
			} catch (e) {
				active = false;
				throw e;
			}
		}
	}

	/** Ends the connection. Can be called several times. */
	public async close(): Promise<void> {
		this._closed = true;
		if (this.disconnected) {
			return;
		}
		this.disconnected = true;
		await this.link.disconnect();
	}
}
