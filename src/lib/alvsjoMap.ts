// The orienteering map of Älvsjö, cut into Web Mercator tiles in
// `static/maps/alvsjo`. The original is turned about 4 degrees, so the tiles
// along the edges are partly transparent.
//
// The tiles are 512 pixels, twice the usual size, so zoom 16 has all the detail
// of the original (0.85 m per pixel). Phones keep them for a month: put a new
// version of the map in a folder with another name.
export const ALVSJO_TILE_URL = '/maps/alvsjo/{z}/{x}/{y}.webp';
export const ALVSJO_MIN_ZOOM = 10;
export const ALVSJO_MAX_ZOOM = 16;

/** The corners of the map (latitude, longitude), from the top left and clockwise. */
export const ALVSJO_OUTLINE: ReadonlyArray<[number, number]> = [
	[59.29786, 17.910885],
	[59.291077, 18.022896],
	[59.256081, 18.014748],
	[59.262856, 17.902851]
];

const lats = ALVSJO_OUTLINE.map(([lat]) => lat);
const lngs = ALVSJO_OUTLINE.map(([, lng]) => lng);
export const ALVSJO_BOUNDS = {
	south: Math.min(...lats),
	north: Math.max(...lats),
	west: Math.min(...lngs),
	east: Math.max(...lngs)
};

function toTile(lat: number, lng: number): [number, number] {
	const sin = Math.sin((lat * Math.PI) / 180);
	const tiles = 2 ** ALVSJO_MAX_ZOOM;
	return [
		Math.floor(((lng + 180) / 360) * tiles),
		Math.floor((0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * tiles)
	];
}

/** Addresses of the sharpest tiles that touch the area. */
export function alvsjoTileUrlsInArea(area: typeof ALVSJO_BOUNDS): string[] {
	const south = Math.max(area.south, ALVSJO_BOUNDS.south);
	const north = Math.min(area.north, ALVSJO_BOUNDS.north);
	const west = Math.max(area.west, ALVSJO_BOUNDS.west);
	const east = Math.min(area.east, ALVSJO_BOUNDS.east);
	if (south >= north || west >= east) return [];

	const [left, top] = toTile(north, west);
	const [right, bottom] = toTile(south, east);
	const urls: string[] = [];
	for (let y = top; y <= bottom; y++) {
		for (let x = left; x <= right; x++) {
			urls.push(
				ALVSJO_TILE_URL.replace('{z}', `${ALVSJO_MAX_ZOOM}`)
					.replace('{x}', `${x}`)
					.replace('{y}', `${y}`)
			);
		}
	}
	return urls;
}
