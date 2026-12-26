// Omaps maps are shown as tiles, so the phone only unpacks the parts it needs.
//
// At tile zoom z the image's longest side is split in 2^z parts, and each tile
// covers a square with that side, counted from the top left corner. Tile
// 0/0/0 is therefore the whole map. A tile is at most OMAPS_TILE_SIZE pixels.
export const OMAPS_TILE_SIZE = 1024;
export const OMAPS_MAX_TILE_ZOOM = 6;
// An unpacked tile takes up to 4 MB, so this caps the detail tiles at 128 MB.
export const OMAPS_MAX_DETAIL_TILES = 32;

type LatLng = [number, number];
export type OmapsTile = { z: number; x: number; y: number };

export type OmapsGeoreference = {
	width: number;
	height: number;
	defaultProjection?: {
		origin: { latitude: number; longitude: number };
		matrix: number[][];
	};
};

export type OmapsProjection = {
	width: number;
	height: number;
	pixelsPerMeter: number;
	toLatLng: (px: number, py: number) => LatLng;
	toPixel: (lat: number, lng: number) => [number, number];
};

const METERS_PER_DEG_LAT = 111320;

/**
 * Omaps stores a 3x3 affine matrix that maps metres from the projection origin
 * to image pixels. The metres are turned into lat/lng with a flat-earth
 * approximation, which is sub-metre accurate for typical orienteering maps.
 * Returns null when the metadata is missing or degenerate.
 */
export function createOmapsProjection(map: OmapsGeoreference): OmapsProjection | null {
	const { width, height } = map;
	const origin = map.defaultProjection?.origin;
	const [rowX, rowY] = map.defaultProjection?.matrix ?? [];
	if (!origin || !Array.isArray(rowX) || !Array.isArray(rowY)) return null;
	const [a, b, tx] = rowX;
	const [c, d, ty] = rowY;
	const det = a * d - b * c;
	const metersPerDegLng = METERS_PER_DEG_LAT * Math.cos((origin.latitude * Math.PI) / 180);
	if (![tx, ty, det, origin.longitude, metersPerDegLng].every(Number.isFinite)) return null;
	if (!(width > 0 && height > 0 && metersPerDegLng > 0) || Math.abs(det) < 1e-12) return null;

	return {
		width,
		height,
		pixelsPerMeter: Math.sqrt(Math.abs(det)),
		toLatLng: (px, py) => {
			const dx = px - tx;
			const dy = py - ty;
			return [
				origin.latitude + (a * dy - c * dx) / det / METERS_PER_DEG_LAT,
				origin.longitude + (d * dx - b * dy) / det / metersPerDegLng
			];
		},
		toPixel: (lat, lng) => {
			const east = (lng - origin.longitude) * metersPerDegLng;
			const north = (lat - origin.latitude) * METERS_PER_DEG_LAT;
			return [a * east + b * north + tx, c * east + d * north + ty];
		}
	};
}

export function omapsTileKey({ z, x, y }: OmapsTile): string {
	return `${z}/${x}/${y}`;
}

export function omapsTileUrl(mapId: number, tile: OmapsTile): string {
	return `/api/omaps/tile/${mapId}/${omapsTileKey(tile)}`;
}

/** Image pixels covered by the tile. */
export function omapsTileRect(projection: OmapsProjection, { z, x, y }: OmapsTile) {
	const side = Math.max(projection.width, projection.height) / 2 ** z;
	return {
		left: x * side,
		top: y * side,
		right: Math.min(projection.width, (x + 1) * side),
		bottom: Math.min(projection.height, (y + 1) * side)
	};
}

/** The tile zoom that is sharp enough for the given screen resolution. */
export function omapsTileZoom(projection: OmapsProjection, screenPixelsPerMeter: number): number {
	const longest = Math.max(projection.width, projection.height);
	const wanted = (longest / projection.pixelsPerMeter) * screenPixelsPerMeter;
	// Above this the tiles have no more detail than the original.
	const sharpest = Math.ceil(Math.log2(longest / OMAPS_TILE_SIZE));
	const zoom = Math.round(Math.log2(wanted / OMAPS_TILE_SIZE));
	return Math.max(0, Math.min(zoom, sharpest, OMAPS_MAX_TILE_ZOOM));
}

/**
 * Tiles that touch the area, which is given by its corners (it may be rotated
 * compared to the map). The ones closest to the middle of the area come first.
 */
export function omapsTilesInArea(
	projection: OmapsProjection,
	z: number,
	corners: ReadonlyArray<LatLng>
): OmapsTile[] {
	const points = corners.map(([lat, lng]) => projection.toPixel(lat, lng));
	const side = Math.max(projection.width, projection.height) / 2 ** z;
	const xs = points.map(([px]) => px);
	const ys = points.map(([, py]) => py);
	const lastX = Math.ceil(projection.width / side) - 1;
	const lastY = Math.ceil(projection.height / side) - 1;
	const middleX = (Math.min(...xs) + Math.max(...xs)) / 2;
	const middleY = (Math.min(...ys) + Math.max(...ys)) / 2;

	const tiles: (OmapsTile & { distance: number })[] = [];
	for (
		let y = Math.max(0, Math.floor(Math.min(...ys) / side));
		y <= Math.min(lastY, Math.floor(Math.max(...ys) / side));
		y++
	) {
		for (
			let x = Math.max(0, Math.floor(Math.min(...xs) / side));
			x <= Math.min(lastX, Math.floor(Math.max(...xs) / side));
			x++
		) {
			const tile = { z, x, y };
			const rect = omapsTileRect(projection, tile);
			if (!touchesConvexShape(rect, points)) continue;
			const distance = Math.hypot(
				(rect.left + rect.right) / 2 - middleX,
				(rect.top + rect.bottom) / 2 - middleY
			);
			tiles.push({ ...tile, distance });
		}
	}
	return tiles
		.sort((first, second) => first.distance - second.distance)
		.map(({ x, y }) => ({ z, x, y }));
}

type Rect = ReturnType<typeof omapsTileRect>;

/** False when one of the shape's edges has the whole rectangle on its outside. */
function touchesConvexShape(rect: Rect, shape: ReadonlyArray<[number, number]>): boolean {
	const rectCorners = [
		[rect.left, rect.top],
		[rect.right, rect.top],
		[rect.right, rect.bottom],
		[rect.left, rect.bottom]
	];
	return shape.every(([x1, y1], i) => {
		const [x2, y2] = shape[(i + 1) % shape.length];
		const side = ([px, py]: number[]) => (x2 - x1) * (py - y1) - (y2 - y1) * (px - x1);
		const inside = Math.sign(side(shape[(i + 2) % shape.length]));
		return rectCorners.some((corner) => side(corner) * inside >= 0);
	});
}

/**
 * CSS `clip-path` that crops a tile to the map's outline (the orange line on
 * omaps.net), which leaves out the white border around the map.
 */
export function omapsTileClipPath(
	projection: OmapsProjection,
	tile: OmapsTile,
	outline: ReadonlyArray<LatLng> | null | undefined
): string {
	if (!outline || outline.length < 3) return '';
	const rect = omapsTileRect(projection, tile);
	const points = outline.map(([lat, lng]) => {
		const [px, py] = projection.toPixel(lat, lng);
		const x = ((px - rect.left) / (rect.right - rect.left)) * 100;
		const y = ((py - rect.top) / (rect.bottom - rect.top)) * 100;
		return `${x.toFixed(3)}% ${y.toFixed(3)}%`;
	});
	return `polygon(${points.join(', ')})`;
}
