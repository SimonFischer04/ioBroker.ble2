import type { AdminConnection } from "@iobroker/socket-client";
import { useEffect, useState } from "react";
import type { BluetoothTopology } from "../../src/lib/bluetooth-topology";

/**
 * Refreshes the current bridge list and per-bridge receptions while a tab is open.
 *
 * @param connection The Admin connection.
 * @param namespace The adapter instance.
 */
export function useBluetoothTopology(
	connection: AdminConnection,
	namespace: string,
): BluetoothTopology | undefined {
	const [snapshot, setSnapshot] = useState<{
		connection: AdminConnection;
		namespace: string;
		topology: BluetoothTopology;
	}>();

	useEffect(() => {
		let cancelled = false;
		let timer: ReturnType<typeof setTimeout>;
		const refresh = async (): Promise<void> => {
			try {
				const response = await connection.sendTo(
					namespace,
					"getBluetoothTopology",
					{},
				);
				if (!cancelled) {
					setSnapshot(
						response?.error === null
							? {
									connection,
									namespace,
									topology: response.result,
								}
							: undefined,
					);
				}
			} catch {
				if (!cancelled) {
					setSnapshot(undefined);
				}
			} finally {
				if (!cancelled) {
					timer = setTimeout(() => void refresh(), 5000);
				}
			}
		};
		void refresh();
		return () => {
			cancelled = true;
			clearTimeout(timer);
		};
	}, [connection, namespace]);

	return snapshot?.connection === connection &&
		snapshot.namespace === namespace
		? snapshot.topology
		: undefined;
}
