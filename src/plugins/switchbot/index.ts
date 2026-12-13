import type { PeripheralInfo } from "../../lib/scanProcessInterface";
import { getServiceData, type Plugin } from "../plugin";
import { startSwitchBot } from "./active";
import { KnownMeters } from "./known-meters";

const serviceIds = ["fd3d", "0d00"];
const meterTypes = new Set(["t", "i", "w", "4", "5"]);
const switchBotCompanyId = 0x0969;

interface MeterReading {
	temperature?: number;
	humidity?: number;
	battery?: number;
}

/** Devices whose service data said they are a meter, for packets with only the manufacturer data */
const knownMeters = new KnownMeters();

/**
 * The manufacturer data of a SwitchBot device, if the packet has it.
 * The layout starts after the two-byte company ID, as noble delivers it.
 *
 * @param peripheral The received packet
 */
function getManufacturerData(peripheral: PeripheralInfo): Buffer | undefined {
	const manufacturer = peripheral.advertisement.manufacturerData;
	return manufacturer &&
		manufacturer.length >= 13 &&
		manufacturer.readUInt16LE(0) === switchBotCompanyId
		? manufacturer
		: undefined;
}

/**
 * Decodes temperature and humidity, the same three bytes in service and manufacturer data
 *
 * @param data The three bytes
 * @param reading Where the values go
 */
function readClimate(data: Buffer, reading: MeterReading): void {
	if (data.length !== 3) {
		return;
	}
	const tenths = data[0] & 0x0f;
	const humidity = data[2] & 0x7f;
	if (tenths <= 9 && humidity <= 100) {
		const degrees = (data[1] & 0x7f) + tenths / 10;
		reading.temperature = (data[1] & 0x80) !== 0 ? degrees : -degrees;
		reading.humidity = humidity;
	}
}

function readMeter(peripheral: PeripheralInfo): MeterReading | undefined {
	const service =
		getServiceData(peripheral, "fd3d") ??
		getServiceData(peripheral, "0d00");
	const manufacturer = getManufacturerData(peripheral);
	const reading: MeterReading = {};

	if (!service) {
		// A Bluetooth proxy may deliver the advertisement (manufacturer data) without the scan
		// response (service data). Read it if the service data said earlier that this is a meter.
		// Only temperature and humidity are in it; the battery comes with the next service data.
		if (
			manufacturer &&
			peripheral.address &&
			knownMeters.has(peripheral.address)
		) {
			readClimate(manufacturer.subarray(10, 13), reading);
		}
		return Object.keys(reading).length ? reading : undefined;
	}

	if (
		service.length < 3 ||
		!meterTypes.has(String.fromCharCode(service[0] & 0x7f).toLowerCase())
	) {
		if (service.length >= 1 && peripheral.address) {
			knownMeters.forget(peripheral.address);
		}
		return;
	}
	if (peripheral.address) {
		knownMeters.remember(peripheral.address);
	}

	const battery = service[2] & 0x7f;
	if (battery <= 100) {
		reading.battery = battery;
	}
	// Newer models have temperature and humidity only in the manufacturer data
	readClimate(
		manufacturer ? manufacturer.subarray(10, 13) : service.subarray(3, 6),
		reading,
	);
	return Object.keys(reading).length ? reading : undefined;
}

const stateDefinitions = {
	temperature: { name: "Temperature", role: "value.temperature", unit: "°C" },
	humidity: { name: "Relative humidity", role: "value.humidity", unit: "%" },
	battery: { name: "Battery", role: "value.battery", unit: "%" },
};

const plugin: Plugin<MeterReading> = {
	name: "switchbot",
	description: "SwitchBot Meter family",
	advertisedServices: serviceIds,
	// Packets with only the manufacturer data have no service to filter by
	manufacturerIds: [switchBotCompanyId],
	isHandling: (peripheral) => readMeter(peripheral) != null,
	createContext: readMeter,
	defineObjects: (context) => ({
		device: { common: { name: "SwitchBot Meter" } },
		channels: undefined,
		states: (Object.keys(context) as (keyof MeterReading)[]).map((id) => ({
			id,
			common: {
				...stateDefinitions[id],
				type: "number",
				read: true,
				write: false,
			},
		})),
	}),
	getValues: (context) => context,
	// Bot actions over a gateway
	start: startSwitchBot,
};

export = plugin;
