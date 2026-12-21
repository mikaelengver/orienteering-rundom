/**
 * Candidate control locations from OpenStreetMap.
 *
 * Controls must never end up on private land, so instead of random points we
 * only use places that are public by nature:
 *  - junctions of public streets, footpaths and tracks
 *  - points well inside forests (open to everyone under allemansrätten)
 */

export type CandidateKind = 'junction' | 'forest';

export interface ControlCandidate {
	lat: number;
	lng: number;
	kind: CandidateKind;
}

const OVERPASS_ENDPOINTS = [
	'https://overpass-api.de/api/interpreter',
	'https://overpass.kumi.systems/api/interpreter',
	'https://overpass.private.coffee/api/interpreter',
	'https://maps.mail.ru/osm/tools/overpass/api/interpreter'
];

// Ways a runner can legally use. Big roads (motorway, trunk, primary) are left
// out on purpose: not pleasant or safe to stand on with a phone.
const PUBLIC_WAY_TYPES = [
	'residential',
	'living_street',
	'unclassified',
	'tertiary',
	'secondary',
	'pedestrian',
	'footway',
	'path',
	'track',
	'cycleway',
	'bridleway',
	'steps',
	'service'
];

// Keep forest controls this far inside the forest edge, so they are not in
// someone's garden next to the forest.
const FOREST_EDGE_MARGIN_M = 40;
// Keep forest controls this far from any building.
const FOREST_BUILDING_MARGIN_M = 60;

type OverpassElement = {
	type: 'node' | 'way' | 'relation';
	id: number;
	lat?: number;
	lon?: number;
	nodes?: number[];
	tags?: Record<string, string>;
	geometry?: Array<{ lat: number; lon: number } | null>;
	members?: Array<{
		type: string;
		role: string;
		geometry?: Array<{ lat: number; lon: number } | null>;
	}>;
	center?: { lat: number; lon: number };
};

type LatLng = [number, number];

function buildQuery(lat: number, lng: number, radius: number): string {
	const around = `(around:${Math.round(radius)},${lat.toFixed(6)},${lng.toFixed(6)})`;
	const wayRegex = `^(${PUBLIC_WAY_TYPES.join('|')})$`;
	const notPrivate = '["access"!~"^(private|no|customers|delivery)$"]["foot"!~"^(private|no)$"]';
	return `[out:json][timeout:25];
way["highway"~"${wayRegex}"]${notPrivate}["service"!~"^(driveway|parking_aisle|drive-through)$"]${around}->.ways;
.ways out body;
.ways >;
out skel qt;
(
  way["landuse"="forest"]${around};
  way["natural"="wood"]${around};
  relation["landuse"="forest"]${around};
  relation["natural"="wood"]${around};
);
out geom;
way["building"]${around};
out center qt;`;
}

// Public Overpass servers are often overloaded and answer 429/504. Try every
// server, and if all fail, wait a moment and go round once more.
const OVERPASS_ROUNDS = 2;
const OVERPASS_RETRY_DELAY_MS = 2000;
const OVERPASS_REQUEST_TIMEOUT_MS = 30000;

async function fetchOverpass(query: string): Promise<OverpassElement[]> {
	let lastError: unknown = null;
	for (let round = 0; round < OVERPASS_ROUNDS; round++) {
		if (round > 0) await new Promise((resolve) => setTimeout(resolve, OVERPASS_RETRY_DELAY_MS));
		for (const endpoint of OVERPASS_ENDPOINTS) {
			try {
				const response = await fetch(endpoint, {
					method: 'POST',
					headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
					body: `data=${encodeURIComponent(query)}`,
					signal: AbortSignal.timeout(OVERPASS_REQUEST_TIMEOUT_MS)
				});
				if (!response.ok) {
					lastError = new Error(`Overpass responded ${response.status}`);
					continue;
				}
				const payload = (await response.json()) as { elements?: OverpassElement[] };
				return payload.elements ?? [];
			} catch (err) {
				lastError = err;
			}
		}
	}
	console.error('All Overpass servers failed', lastError);
	throw new Error(
		'The map data servers (OpenStreetMap Overpass) are busy right now. Please try again in a minute.'
	);
}

const METERS_PER_DEG_LAT = 111320;

/** Local flat projection in meters around a reference latitude. */
function toXY(point: LatLng, refLat: number): [number, number] {
	return [
		point[1] * METERS_PER_DEG_LAT * Math.cos((refLat * Math.PI) / 180),
		point[0] * METERS_PER_DEG_LAT
	];
}

function pointInRing(point: [number, number], ring: [number, number][]): boolean {
	let inside = false;
	for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
		const [xi, yi] = ring[i];
		const [xj, yj] = ring[j];
		if (yi > point[1] !== yj > point[1] && point[0] < ((xj - xi) * (point[1] - yi)) / (yj - yi) + xi) {
			inside = !inside;
		}
	}
	return inside;
}

function distanceToSegment(p: [number, number], a: [number, number], b: [number, number]): number {
	const dx = b[0] - a[0];
	const dy = b[1] - a[1];
	const lengthSq = dx * dx + dy * dy;
	let t = lengthSq > 0 ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / lengthSq : 0;
	t = Math.max(0, Math.min(1, t));
	return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

function distanceToRing(point: [number, number], ring: [number, number][]): number {
	let best = Infinity;
	for (let i = 0; i < ring.length - 1; i++) {
		best = Math.min(best, distanceToSegment(point, ring[i], ring[i + 1]));
	}
	return best;
}

/** Join the outer member ways of a multipolygon into closed rings. */
function joinRings(parts: LatLng[][]): LatLng[][] {
	const rings: LatLng[][] = [];
	const remaining = parts.filter((part) => part.length > 1).map((part) => [...part]);
	const same = (a: LatLng, b: LatLng) => a[0] === b[0] && a[1] === b[1];

	while (remaining.length > 0) {
		const ring = remaining.shift()!;
		let extended = true;
		while (!same(ring[0], ring[ring.length - 1]) && extended) {
			extended = false;
			const end = ring[ring.length - 1];
			for (let i = 0; i < remaining.length; i++) {
				const part = remaining[i];
				if (same(part[0], end)) {
					ring.push(...part.slice(1));
				} else if (same(part[part.length - 1], end)) {
					ring.push(...part.slice(0, -1).reverse());
				} else {
					continue;
				}
				remaining.splice(i, 1);
				extended = true;
				break;
			}
		}
		if (ring.length >= 4 && same(ring[0], ring[ring.length - 1])) {
			rings.push(ring);
		}
	}
	return rings;
}

function toLatLngs(geometry: Array<{ lat: number; lon: number } | null> | undefined): LatLng[] {
	return (geometry ?? []).filter((p): p is { lat: number; lon: number } => !!p).map((p) => [p.lat, p.lon]);
}

/**
 * Load candidate control locations within `radius` meters of a point.
 */
export async function loadControlCandidates(
	lat: number,
	lng: number,
	radius: number
): Promise<ControlCandidate[]> {
	const elements = await fetchOverpass(buildQuery(lat, lng, radius));

	const nodeCoords = new Map<number, LatLng>();
	const nodeWayCount = new Map<number, number>();
	const forestRings: LatLng[][] = [];
	const buildings: LatLng[] = [];

	for (const element of elements) {
		if (element.type === 'node' && element.lat !== undefined && element.lon !== undefined) {
			nodeCoords.set(element.id, [element.lat, element.lon]);
		}
	}

	for (const element of elements) {
		const tags = element.tags ?? {};
		if (element.type === 'way' && tags.highway && element.nodes) {
			// Count each node once per way, so a closed loop doesn't count itself.
			for (const nodeId of new Set(element.nodes)) {
				nodeWayCount.set(nodeId, (nodeWayCount.get(nodeId) ?? 0) + 1);
			}
		} else if (element.type === 'way' && tags.building && element.center) {
			buildings.push([element.center.lat, element.center.lon]);
		} else if (element.type === 'way' && (tags.landuse === 'forest' || tags.natural === 'wood')) {
			const ring = toLatLngs(element.geometry);
			if (ring.length >= 4) forestRings.push(ring);
		} else if (element.type === 'relation' && (tags.landuse === 'forest' || tags.natural === 'wood')) {
			const outers = (element.members ?? [])
				.filter((member) => member.type === 'way' && member.role !== 'inner')
				.map((member) => toLatLngs(member.geometry));
			forestRings.push(...joinRings(outers));
		}
	}

	const candidates: ControlCandidate[] = [];

	// Junctions: nodes shared by two or more public ways.
	for (const [nodeId, count] of nodeWayCount) {
		if (count < 2) continue;
		const coords = nodeCoords.get(nodeId);
		if (coords) candidates.push({ lat: coords[0], lng: coords[1], kind: 'junction' });
	}

	// Forest points: a grid inside each forest, away from the edge and buildings.
	const buildingXY = buildings.map((b) => toXY(b, lat));
	const GRID_M = 60;
	for (const ringLatLng of forestRings) {
		const ring = ringLatLng.map((p) => toXY(p, lat));
		const xs = ring.map((p) => p[0]);
		const ys = ring.map((p) => p[1]);
		const minX = Math.min(...xs);
		const maxX = Math.max(...xs);
		const minY = Math.min(...ys);
		const maxY = Math.max(...ys);
		// Skip forests too small to keep a margin to the edge.
		if (maxX - minX < FOREST_EDGE_MARGIN_M * 2 || maxY - minY < FOREST_EDGE_MARGIN_M * 2) continue;
		for (let x = minX + GRID_M / 2; x < maxX; x += GRID_M) {
			for (let y = minY + GRID_M / 2; y < maxY; y += GRID_M) {
				const p: [number, number] = [x, y];
				if (!pointInRing(p, ring)) continue;
				if (distanceToRing(p, ring) < FOREST_EDGE_MARGIN_M) continue;
				if (buildingXY.some((b) => Math.hypot(b[0] - x, b[1] - y) < FOREST_BUILDING_MARGIN_M)) {
					continue;
				}
				const pointLat = y / METERS_PER_DEG_LAT;
				const pointLng = x / (METERS_PER_DEG_LAT * Math.cos((lat * Math.PI) / 180));
				candidates.push({ lat: pointLat, lng: pointLng, kind: 'forest' });
			}
		}
	}

	return candidates;
}
