import { loadControlCandidates, type ControlCandidate } from '$lib/osmCandidates';

export interface ControlPoint {
	lat: number;
	lng: number;
	name: string;
	index: number;
	kind?: 'junction' | 'forest';
}

export interface OrienteeringCourse {
	startPoint: ControlPoint;
	controls: ControlPoint[];
	goalPoint: ControlPoint;
	totalDistance: number;
	route: [number, number][];
	/** Set when the course was loaded from Livelox, which must be credited. */
	liveloxEventId?: number;
}

/**
 * Calculate distance between two lat/lng points in meters
 */
export function getDistance(lat1: number, lng1: number, lat2: number, lng2: number): number {
	const R = 6371000; // Earth's radius in meters
	const dLat = ((lat2 - lat1) * Math.PI) / 180;
	const dLng = ((lng2 - lng1) * Math.PI) / 180;
	const a =
		Math.sin(dLat / 2) * Math.sin(dLat / 2) +
		Math.cos((lat1 * Math.PI) / 180) *
			Math.cos((lat2 * Math.PI) / 180) *
			Math.sin(dLng / 2) *
			Math.sin(dLng / 2);
	const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
	return R * c;
}

function getOrientation(
	a: [number, number],
	b: [number, number],
	c: [number, number]
): number {
	const value = (b[1] - a[1]) * (c[0] - b[0]) - (b[0] - a[0]) * (c[1] - b[1]);
	if (Math.abs(value) < 1e-12) return 0;
	return value > 0 ? 1 : 2;
}

function isPointOnSegment(
	a: [number, number],
	b: [number, number],
	c: [number, number]
): boolean {
	return (
		b[0] <= Math.max(a[0], c[0]) &&
		b[0] >= Math.min(a[0], c[0]) &&
		b[1] <= Math.max(a[1], c[1]) &&
		b[1] >= Math.min(a[1], c[1])
	);
}

function segmentsIntersect(
	p1: [number, number],
	q1: [number, number],
	p2: [number, number],
	q2: [number, number]
): boolean {
	const o1 = getOrientation(p1, q1, p2);
	const o2 = getOrientation(p1, q1, q2);
	const o3 = getOrientation(p2, q2, p1);
	const o4 = getOrientation(p2, q2, q1);

	if (o1 !== o2 && o3 !== o4) {
		return true;
	}

	if (o1 === 0 && isPointOnSegment(p1, p2, q1)) return true;
	if (o2 === 0 && isPointOnSegment(p1, q2, q1)) return true;
	if (o3 === 0 && isPointOnSegment(p2, p1, q2)) return true;
	if (o4 === 0 && isPointOnSegment(p2, q1, q2)) return true;

	return false;
}

function createsRouteOverlap(
	routePoints: [number, number][],
	candidate: [number, number]
): boolean {
	if (routePoints.length < 3) return false;

	const lastPoint = routePoints[routePoints.length - 1];
	for (let i = 0; i < routePoints.length - 2; i++) {
		if (segmentsIntersect(routePoints[i], routePoints[i + 1], lastPoint, candidate)) {
			return true;
		}
	}

	return false;
}

/**
 * Generate an orienteering course that starts and finishes at the user's
 * position. Controls are only placed on public street/path junctions or deep
 * inside forests (from OpenStreetMap), never on random points that could be
 * private land.
 */
export async function generateCourse(
	userLat: number,
	userLng: number,
	distanceKm: number,
	numControls: number
): Promise<OrienteeringCourse> {
	const totalMeters = distanceKm * 1000;
	const targetLeg = totalMeters / (numControls + 1);
	// A loop of this length rarely goes further from home than ~40% of it.
	const searchRadius = Math.min(8000, Math.max(800, totalMeters * 0.45 + 200));

	const candidates = await loadControlCandidates(userLat, userLng, searchRadius);
	if (candidates.length < numControls) {
		throw new Error(
			'Not enough public streets, paths or forest nearby for this course. Try fewer controls or a longer distance.'
		);
	}

	const start: [number, number] = [userLat, userLng];
	const minLeg = Math.max(80, targetLeg * 0.5);
	const maxLeg = Math.max(minLeg + 100, targetLeg * 1.6);
	const minSpacing = Math.min(150, targetLeg * 0.6);

	const tryBuild = (): ControlCandidate[] | null => {
		const chosen: ControlCandidate[] = [];
		let current = start;
		for (let i = 0; i < numControls; i++) {
			const legsLeft = numControls - i; // legs after this control, incl. finish
			const routePoints: [number, number][] = [
				start,
				...chosen.map((c) => [c.lat, c.lng] as [number, number])
			];
			const options = candidates.filter((candidate) => {
				const legLength = getDistance(current[0], current[1], candidate.lat, candidate.lng);
				if (legLength < minLeg || legLength > maxLeg) return false;
				// Must still be able to get home in the remaining legs.
				const toHome = getDistance(candidate.lat, candidate.lng, start[0], start[1]);
				if (toHome > targetLeg * legsLeft * 1.1) return false;
				// Last control should not be right next to the finish.
				if (legsLeft === 1 && toHome < minLeg) return false;
				if (getDistance(candidate.lat, candidate.lng, start[0], start[1]) < minSpacing) return false;
				if (
					chosen.some((c) => getDistance(c.lat, c.lng, candidate.lat, candidate.lng) < minSpacing)
				) {
					return false;
				}
				return !createsRouteOverlap(routePoints, [candidate.lat, candidate.lng]);
			});
			if (options.length === 0) return null;
			// Prefer legs close to the target length, with some randomness.
			const scored = options
				.map((candidate) => ({
					candidate,
					score:
						Math.abs(getDistance(current[0], current[1], candidate.lat, candidate.lng) - targetLeg) +
						Math.random() * targetLeg * 0.6
				}))
				.sort((a, b) => a.score - b.score);
			const pick = scored[Math.floor(Math.random() * Math.min(5, scored.length))].candidate;
			chosen.push(pick);
			current = [pick.lat, pick.lng];
		}
		// The way back to the finish must not cross the course either.
		// (Skip the first leg, which shares the start point with the last leg.)
		const routePoints: [number, number][] = [start, ...chosen.map((c) => [c.lat, c.lng] as [number, number])];
		const last = routePoints[routePoints.length - 1];
		for (let i = 1; i < routePoints.length - 2; i++) {
			if (segmentsIntersect(routePoints[i], routePoints[i + 1], last, start)) return null;
		}
		return chosen;
	};

	let chosen: ControlCandidate[] | null = null;
	for (let attempt = 0; attempt < 200 && !chosen; attempt++) {
		chosen = tryBuild();
	}
	if (!chosen) {
		throw new Error(
			'Could not fit a course on public streets, paths or forest here. Try other settings.'
		);
	}

	const startPoint: ControlPoint = { lat: userLat, lng: userLng, name: 'Start', index: 0 };
	const controls: ControlPoint[] = chosen.map((candidate, i) => ({
		lat: candidate.lat,
		lng: candidate.lng,
		name: `Control ${i + 1}`,
		index: i + 1,
		kind: candidate.kind
	}));
	const goalPoint: ControlPoint = {
		lat: userLat,
		lng: userLng,
		name: 'Goal',
		index: controls.length + 1
	};

	const route: [number, number][] = [
		[startPoint.lat, startPoint.lng],
		...controls.map((c) => [c.lat, c.lng] as [number, number]),
		[goalPoint.lat, goalPoint.lng]
	];
	let totalDistance = 0;
	for (let i = 0; i < route.length - 1; i++) {
		totalDistance += getDistance(route[i][0], route[i][1], route[i + 1][0], route[i + 1][1]);
	}

	return { startPoint, controls, goalPoint, totalDistance, route };
}

/**
 * Check if user is within distance of a control point
 */
export function isNearControl(
	userLat: number,
	userLng: number,
	controlLat: number,
	controlLng: number,
	thresholdMeters: number = 20
): boolean {
	const distance = getDistance(userLat, userLng, controlLat, controlLng);
	return distance <= thresholdMeters;
}
