import React, { useEffect, useImperativeHandle, useRef, useState } from "react";
import { DataSet } from "vis-data";
import { Network, type Edge, type Node } from "vis-network";

export type SignalQuality = "strong" | "medium" | "weak" | "unknown";

/** Colors provided by both supported generations of the Admin theme. */
export interface MapPalette {
	/** Border color of controls and panels. */
	divider: string;
	/** Text colors for labels and captions. */
	text: Record<"primary" | "secondary", string>;
	/** Background color of the Admin panel. */
	background: Record<"paper", string>;
	/** Theme color for interactive controls. */
	primary: Record<"main", string>;
}

/** A device or scanner node. */
export interface GraphNode {
	id: string;
	label: string;
}

/** A scanner's reception of one device. */
export interface GraphReception {
	scannerId: string;
	deviceId: string;
	/** The most recent signal strength in dBm. */
	rssi: number | null;
	/** The signal range used to color the edge. */
	quality: SignalQuality;
	/** Draw an older reading with a dashed edge. */
	stale: boolean;
}

interface GraphProps {
	devices: GraphNode[];
	scanners: GraphNode[];
	receptions: GraphReception[];
	showRssi: boolean;
	selected: string;
	onSelect: (id: string) => void;
	colors: Record<SignalQuality, string>;
	palette: MapPalette;
	dark: boolean;
	scannerIcon: string;
	background: string;
	label: string;
}

/** Viewport controls for the map toolbar and device selector. */
export interface BluetoothMapGraphHandle {
	/** Bring all nodes into view. */
	fit: () => void;
	/** Multiply the current zoom level by the given factor. */
	zoom: (factor: number) => void;
	/** Center the view on the given node. */
	focus: (id: string) => void;
}

const animation = { duration: 220, easingFunction: "easeInOutQuad" } as const;

/**
 * Place devices in rings that stay stable as their signal strengths change.
 *
 * @param devices The devices to place around the scanner.
 */
function deviceNodes(devices: GraphNode[], innerRadius: number): Node[] {
	const byId = [...devices].sort((a, b) => a.id.localeCompare(b.id));
	const nodes: Node[] = [];
	const labelSpacing = 124;
	let radius = innerRadius + 154;

	while (nodes.length < byId.length) {
		const start = nodes.length;
		const count = Math.min(
			byId.length - start,
			Math.floor((2 * Math.PI * radius) / labelSpacing),
		);
		for (let i = 0; i < count; i++) {
			const device = byId[start + i];
			const angle = (i * 2 * Math.PI) / count - Math.PI / 2;
			nodes.push({
				id: device.id,
				label: device.label,
				x: Math.cos(angle) * radius,
				y: Math.sin(angle) * radius,
			});
		}
		radius += labelSpacing;
	}
	return nodes;
}

export const BluetoothMapGraph = React.forwardRef<
	BluetoothMapGraphHandle,
	GraphProps
>(function BluetoothMapGraph(
	{
		devices,
		scanners,
		receptions,
		showRssi,
		selected,
		onSelect,
		colors,
		palette,
		dark,
		scannerIcon,
		background,
		label,
	},
	ref,
): React.ReactElement {
	const canvas = useRef<HTMLDivElement>(null);
	const network = useRef<Network | undefined>(undefined);
	const fittedScanners = useRef<string | undefined>(undefined);
	const [graph] = useState(() => ({
		nodes: new DataSet<Node>(),
		edges: new DataSet<Edge>(),
	}));

	useImperativeHandle(
		ref,
		() => ({
			fit: () => network.current?.fit({ animation }),
			zoom: (factor) => {
				const view = network.current;
				if (view) {
					view.moveTo({
						scale: Math.min(
							3,
							Math.max(0.02, view.getScale() * factor),
						),
						animation,
					});
				}
			},
			focus: (id) =>
				network.current?.focus(id, { locked: false, animation }),
		}),
		[],
	);

	useEffect(() => {
		if (!canvas.current) {
			return;
		}
		const view = new Network(canvas.current, graph, {
			physics: false,
			layout: { improvedLayout: false },
			interaction: {
				dragNodes: false,
				hover: true,
				keyboard: { enabled: true, bindToWindow: false },
			},
			nodes: {
				shape: "dot",
				size: 12,
				borderWidth: 2,
				borderWidthSelected: 3,
			},
			edges: { smooth: false },
		});
		view.on(
			"click",
			(event: {
				/** IDs of the nodes selected by the pointer. */
				nodes: string[];
			}) => {
				onSelect(event.nodes[0] ?? "");
			},
		);
		network.current = view;
		fittedScanners.current = undefined;

		return () => {
			view.destroy();
			network.current = undefined;
		};
	}, [graph, onSelect]);

	useEffect(() => {
		const ids = new Set<string | number>(
			[...devices, ...scanners].map(({ id }) => id),
		);
		graph.nodes.remove(graph.nodes.getIds().filter((id) => !ids.has(id)));

		const font = {
			color: palette.text.primary,
			size: 14,
			face: "Roboto, Arial",
			strokeColor: background,
			strokeWidth: 4,
		};
		const deviceColor = dark ? "#b2a2f3" : "#6853c5";
		const innerRadius =
			scanners.length > 1 ? Math.max(100, scanners.length * 38) : 0;
		graph.nodes.update([
			...scanners.map((scanner, index) => {
				const angle =
					(index * 2 * Math.PI) / scanners.length - Math.PI / 2;
				return {
					...scanner,
					x: Math.cos(angle) * innerRadius,
					y: Math.sin(angle) * innerRadius,
					shape: "circularImage",
					image: scannerIcon,
					imagePadding: 7,
					size: 28,
					color: {
						background: "#fff",
						border: "#7298f5",
						highlight: { background: "#fff", border: "#466ae8" },
					},
					shadow: {
						enabled: true,
						color: "rgba(69, 115, 242, 0.35)",
						size: 20,
						x: 0,
						y: 0,
					},
					font: { ...font, size: 16 },
				};
			}),
			...deviceNodes(devices, innerRadius).map((node) => ({
				...node,
				color: {
					background: deviceColor,
					border: palette.background.paper,
					highlight: {
						background: deviceColor,
						border: palette.primary.main,
					},
					hover: {
						background: deviceColor,
						border: palette.primary.main,
					},
				},
				font,
			})),
		]);
		const edges = receptions.map((reception) => {
			const color = colors[reception.quality];
			return {
				id: JSON.stringify([reception.scannerId, reception.deviceId]),
				from: reception.scannerId,
				to: reception.deviceId,
				color: {
					color,
					highlight: color,
					hover: color,
					inherit: false,
				},
				dashes: reception.stale,
				width: 2,
				label:
					showRssi && reception.rssi !== null
						? `${reception.rssi} dBm`
						: "",
				font: {
					...font,
					size: 12,
					color,
					background: palette.background.paper,
					strokeWidth: 0,
				},
			};
		});
		const edgeIds = new Set<string | number>(edges.map(({ id }) => id));
		graph.edges.remove(
			graph.edges.getIds().filter((id) => !edgeIds.has(id)),
		);
		graph.edges.update(edges);

		const scannerIds = JSON.stringify(scanners.map(({ id }) => id));
		if (
			fittedScanners.current !== scannerIds &&
			ids.size > 0 &&
			network.current
		) {
			network.current.fit();
			fittedScanners.current = scannerIds;
		}
	}, [
		background,
		colors,
		dark,
		devices,
		graph,
		palette,
		scannerIcon,
		scanners,
		receptions,
		showRssi,
	]);

	useEffect(() => {
		network.current?.selectNodes(
			graph.nodes.get(selected) ? [selected] : [],
		);
	}, [devices, graph.nodes, scanners, selected]);

	return (
		<div
			className="ble-map-canvas"
			role="region"
			aria-label={label}
			ref={canvas}
		/>
	);
});
