// Where the runner has been, split into lines coloured by running speed.
import type { LatLngTuple } from 'leaflet';

/** Slowest first. `minKmh` is the lowest speed that gets the colour. */
export const SPEED_COLORS = [
	{ minKmh: 0, color: '#e60000' }, // red
	{ minKmh: 7, color: '#ff8c00' }, // orange
	{ minKmh: 9, color: '#ffe600' }, // yellow
	{ minKmh: 11, color: '#adff2f' }, // greenyellow
	{ minKmh: 12, color: '#00a000' } // green
] as const;

/** One list of lines for each entry in SPEED_COLORS. */
export type RunTrackLines = LatLngTuple[][][];

// Smaller moves are GPS noise, such as when standing still.
const MIN_STEP_M = 3;
// Less certain fixes would draw spikes across the map.
const MAX_ACCURACY_M = 40;
// Without fixes for this long the way taken is unknown, so leave a gap.
const MAX_GAP_MS = 15000;
const METERS_PER_DEG_LAT = 111320;

function distanceM(a: LatLngTuple, b: LatLngTuple): number {
	const x = (b[1] - a[1]) * Math.cos((a[0] * Math.PI) / 180);
	return Math.hypot(x, b[0] - a[0]) * METERS_PER_DEG_LAT;
}

function speedColorIndex(speedMps: number): number {
	const kmh = speedMps * 3.6;
	return Math.max(
		0,
		SPEED_COLORS.findLastIndex(({ minKmh }) => kmh >= minKmh)
	);
}

export function createRunTrack() {
	// One list of lines per speed colour, so the map needs only one layer each.
	let lines: RunTrackLines = [];
	let lastPoint: LatLngTuple | null = null;
	let lastFixTime = 0;
	let lastColor = -1;

	const reset = () => {
		lines = SPEED_COLORS.map(() => []);
		lastPoint = null;
		lastFixTime = 0;
		lastColor = -1;
	};
	reset();

	return {
		reset,
		add(position: GeolocationPosition, speedMps: number | null) {
			const { latitude, longitude, accuracy } = position.coords;
			const time = position.timestamp;
			if (accuracy > MAX_ACCURACY_M || time <= lastFixTime) return;

			const point: LatLngTuple = [latitude, longitude];
			const isGap = time - lastFixTime > MAX_GAP_MS;
			lastFixTime = time;
			if (!lastPoint || isGap) {
				lastPoint = point;
				lastColor = -1;
				return;
			}
			if (distanceM(lastPoint, point) < MIN_STEP_M) return;

			const color = speedColorIndex(speedMps ?? 0);
			if (color === lastColor) {
				lines[color][lines[color].length - 1].push(point);
			} else {
				lines[color].push([lastPoint, point]);
			}
			lastPoint = point;
			lastColor = color;
		},
		/** The lines for each entry in SPEED_COLORS. */
		lines: () => lines
	};
}
