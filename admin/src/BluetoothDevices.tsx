import type { AdminConnection } from "@iobroker/socket-client";
import React, { useEffect, useMemo, useState } from "react";
import {
	DEVICE_MANAGER_PREFIX,
	bluetoothDevicesCommand,
} from "../../src/lib/device-manager-commands";
import { translations, type BluetoothAdminProps } from "./BluetoothMap";

type AdminContext = BluetoothAdminProps["oContext"];

interface DeviceManagerProps {
	socket: AdminConnection;
	selectedInstance: string;
	themeName: string;
	theme: AdminContext["theme"];
	themeType: AdminContext["themeType"];
	isFloatComma: boolean;
	dateFormat: string;
	triggerLoad: number;
}

interface BluetoothDevicesProps {
	oContext: AdminContext & {
		DeviceManager?: React.ComponentType<DeviceManagerProps>;
		isFloatComma: boolean;
		dateFormat: string;
	};
	themeName: string;
	alive: boolean;
}

/**
 * Renders Admin's Device Manager against the Bluetooth peripheral inventory.
 *
 * @param props Props provided by JSONConfig.
 */
export function BluetoothDevices({
	oContext,
	themeName,
	alive,
}: BluetoothDevicesProps): React.ReactElement {
	const {
		adapterName,
		instance,
		socket,
		DeviceManager,
		theme,
		themeType,
		isFloatComma,
		dateFormat,
	} = oContext;
	const namespace = `${adapterName}.${instance}`;
	const [triggerLoad, setTriggerLoad] = useState(0);
	const deviceSocket = useMemo(
		() =>
			new Proxy(socket, {
				get(target, property) {
					if (property === "sendTo") {
						return <T,>(
							receiver: string,
							command: string,
							data?: unknown,
						) =>
							target.sendTo<T>(
								receiver,
								receiver === namespace &&
									command.startsWith(DEVICE_MANAGER_PREFIX)
									? bluetoothDevicesCommand(command)
									: command,
								data,
							);
					}
					const value = Reflect.get(target, property, target);
					return typeof value === "function"
						? value.bind(target)
						: value;
				},
			}),
		[namespace, socket],
	);

	useEffect(() => {
		if (!alive) {
			return;
		}
		const timer = setInterval(
			() => setTriggerLoad((value) => value + 1),
			15_000,
		);
		return () => clearInterval(timer);
	}, [alive]);

	if (!DeviceManager) {
		const language = oContext.systemConfig?.language ?? "en";
		const key = "Could not load Bluetooth devices.";
		return <p role="alert">{translations[language]?.[key] ?? key}</p>;
	}
	return (
		<DeviceManager
			key={namespace}
			socket={deviceSocket}
			selectedInstance={namespace}
			themeName={themeName}
			theme={theme}
			themeType={themeType}
			isFloatComma={isFloatComma}
			dateFormat={dateFormat}
			triggerLoad={triggerLoad}
		/>
	);
}
