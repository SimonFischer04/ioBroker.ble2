import React from "react";
import {
	getDeviceName,
	translations,
	type BluetoothAdminProps,
} from "./BluetoothMap";
import { useBluetoothDevices } from "./useBluetoothDevices";
import { useBluetoothTopology } from "./useBluetoothTopology";

/** Lists the instance's recorded and recently heard Bluetooth devices. */
export function BluetoothDeviceList({
	oContext,
}: BluetoothAdminProps): React.ReactElement {
	const { adapterName, instance, socket, systemConfig } = oContext;
	const namespace = `${adapterName}.${instance}`;
	const language = systemConfig?.language ?? "en";
	const t = (key: string): string => translations[language]?.[key] ?? key;
	const { data, retry } = useBluetoothDevices(socket, namespace);
	const topology = useBluetoothTopology(socket, namespace);
	const bridges = new Map(
		topology?.bridges.map(({ id, endpoint }) => [id, endpoint]),
	);
	const recent = new Map(
		topology?.devices.map((device) => [device.address, device]),
	);
	const rows = new Map(
		(topology?.devices ?? []).map(({ address, name, gateways }) => [
			address,
			{
				address,
				name: name?.trim() || address,
				recorded: false,
				lastSeen: Math.max(
					...gateways.map(({ lastSeen }) => lastSeen),
					0,
				),
			},
		]),
	);
	if (data.status === "ready") {
		for (const { object, lastSeen } of data.devices) {
			const address =
				object.native?.address ||
				object._id.slice(namespace.length + 1);
			rows.set(address, {
				address,
				name: getDeviceName(object.common.name, language, address),
				recorded: true,
				lastSeen: Math.max(
					lastSeen ?? 0,
					rows.get(address)?.lastSeen ?? 0,
				),
			});
		}
	}
	const sorted = [...rows.values()].sort(
		(a, b) =>
			a.name.localeCompare(b.name, language) ||
			a.address.localeCompare(b.address),
	);

	return (
		<section className="ble-device-list" aria-label={t("Devices")}>
			{data.status === "loading" && (
				<p role="status">{t("Loading Bluetooth devices")}</p>
			)}
			{data.status === "error" && (
				<p role="alert">
					{t("Could not load Bluetooth devices.")}{" "}
					<button type="button" onClick={retry}>
						{t("Retry")}
					</button>
				</p>
			)}
			{data.status === "ready" && !sorted.length && (
				<p>{t("No BLE devices found.")}</p>
			)}
			{sorted.length > 0 && (
				<table>
					<thead>
						<tr>
							<th scope="col">{t("Device name")}</th>
							<th scope="col">{t("Bluetooth address")}</th>
							<th scope="col">{t("Status")}</th>
							<th scope="col">{t("Last seen")}</th>
							<th scope="col">{t("Received by")}</th>
						</tr>
					</thead>
					<tbody>
						{sorted.map(({ address, name, lastSeen, recorded }) => (
							<tr key={address}>
								<th scope="row">{name}</th>
								<td>
									<code>{address}</code>
								</td>
								<td>
									{t(recorded ? "Recorded" : "Discovered")}
								</td>
								<td>
									{lastSeen
										? new Date(lastSeen).toLocaleString(
												language,
											)
										: "—"}
								</td>
								<td>
									{recent
										.get(address)
										?.gateways.map(
											({ id, rssi }) =>
												`${bridges.get(id) ?? id} (${rssi} dBm)`,
										)
										.join(", ") || "—"}
								</td>
							</tr>
						))}
					</tbody>
				</table>
			)}
		</section>
	);
}
