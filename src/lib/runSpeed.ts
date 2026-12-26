// Current running speed, smoothed over the last few seconds.
const WINDOW_MS = 6000;
const MAX_FIX_AGE_MS = 10000;
const EARTH_RADIUS_M = 6371000;
// Slower than this counts as standing still.
const MIN_SPEED_MPS = 0.5;

type Fix = { lat: number; lng: number; accuracy: number; speed: number | null; time: number };

function distanceM(a: Fix, b: Fix): number {
	const rad = Math.PI / 180;
	const x = (b.lng - a.lng) * rad * Math.cos(((a.lat + b.lat) / 2) * rad);
	const y = (b.lat - a.lat) * rad;
	return Math.hypot(x, y) * EARTH_RADIUS_M;
}

export function createSpeedMeter() {
	let fixes: Fix[] = [];

	return {
		reset() {
			fixes = [];
		},
		add(position: GeolocationPosition) {
			const { latitude, longitude, accuracy, speed } = position.coords;
			const time = position.timestamp;
			// The browser may hand out the same cached fix more than once.
			if (fixes.length > 0 && time <= fixes[fixes.length - 1].time) return;
			fixes.push({
				lat: latitude,
				lng: longitude,
				accuracy,
				speed: speed !== null && speed >= 0 ? speed : null,
				time
			});
			fixes = fixes.filter((fix) => time - fix.time <= WINDOW_MS);
		},
		/** Metres per second, or null when there is no recent speed to show. */
		current(now = Date.now()): number | null {
			const last = fixes[fixes.length - 1];
			if (!last || now - last.time > MAX_FIX_AGE_MS) return null;

			// The GPS chip's own speed is steadier than the change in position.
			const measured = fixes.flatMap((fix) => (fix.speed === null ? [] : [fix.speed]));
			if (measured.length > 0) {
				return measured.reduce((sum, speed) => sum + speed, 0) / measured.length;
			}

			const first = fixes[0];
			if (first === last) return null;
			const moved = distanceM(first, last);
			// Ignore movement that is smaller than the GPS noise.
			if (moved < Math.max(5, last.accuracy / 2)) return 0;
			return moved / ((last.time - first.time) / 1000);
		}
	};
}

/** Running pace, such as "5:30 /km". */
export function formatPace(speedMps: number | null): string {
	if (speedMps === null || speedMps < MIN_SPEED_MPS) return '– /km';
	const secondsPerKm = Math.round(1000 / speedMps);
	return `${Math.floor(secondsPerKm / 60)}:${String(secondsPerKm % 60).padStart(2, '0')} /km`;
}
