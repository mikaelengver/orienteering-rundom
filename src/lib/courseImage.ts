// Draws the whole course, the map below it and the run track into one picture.
import type { OrienteeringCourse } from './courseGenerator';
import {
	omapsTileRect,
	omapsTilesInArea,
	omapsTileUrl,
	omapsTileZoom,
	type OmapsProjection,
	type OmapsTile
} from './omapsTiles';
import { SPEED_COLORS, type RunTrackLines } from './runTrack';

type Point = [number, number];
export type Bounds = { south: number; north: number; west: number; east: number };

export type CourseImageOmap = {
	id: number;
	projection: OmapsProjection;
	/** The map without its white border. The whole image is used when missing. */
	outline: ReadonlyArray<Point> | null;
};

export type CourseImageBackground = {
	/** Address of a square Web Mercator tile. The server must allow CORS. */
	tileUrl: (z: number, x: number, y: number) => string;
	/** The sharpest zoom level there are tiles for. */
	maxZoom?: number;
	/** The area the map covers, when that is not the whole world. */
	outline?: ReadonlyArray<Readonly<Point>>;
};

export type CourseImageOptions = {
	course: OrienteeringCourse;
	track: RunTrackLines;
	bounds: Bounds;
	/** Orienteering maps, the topmost first. */
	omaps: CourseImageOmap[];
	/** Maps under the orienteering maps, the topmost first. */
	backgrounds: CourseImageBackground[];
	attribution: string;
	title: string;
	signal?: AbortSignal;
};

const COURSE_COLOR = '#ec4899';
export const TRACK_OUTLINE_COLOR = '#111827';

// 2400 x 2400 pixels take 23 MB in memory, which an iPhone copes with.
const MAX_SIDE_PX = 2400;
const MIN_SIDE_PX = 1200;
const PIXELS_PER_METER = 2;
// Narrower courses get more map at the sides instead of a thin strip.
const MAX_ASPECT = 1.6;
const MARGIN = 0.08;
const MIN_MARGIN_M = 60;
const EARTH_CIRCUMFERENCE_M = 40075016.686;
const BACKGROUND_TILE_PX = 360;
const BACKGROUND_MAX_ZOOM = 19;
const PARALLEL_DOWNLOADS = 3;
const TILE_TIMEOUT_MS = 45_000;
// Points per side used to tell which parts of the picture have a map already.
const COVERAGE_STEPS = 48;

/** Web Mercator, with the whole world between 0 and 1. */
function mercator([lat, lng]: Readonly<Point>): Point {
	const sin = Math.sin((lat * Math.PI) / 180);
	return [(lng + 180) / 360, 0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)];
}

function fromMercator([x, y]: Point): Point {
	return [(Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI, x * 360 - 180];
}

function createFrame(bounds: Bounds) {
	const [left, top] = mercator([bounds.north, bounds.west]);
	const [right, bottom] = mercator([bounds.south, bounds.east]);
	const middleLat = (bounds.north + bounds.south) / 2;
	const metersPerUnit = EARTH_CIRCUMFERENCE_M * Math.cos((middleLat * Math.PI) / 180);

	const addMargin = (size: number) => size + 2 * Math.max(size * MARGIN, MIN_MARGIN_M);
	let widthM = addMargin((right - left) * metersPerUnit);
	let heightM = addMargin((bottom - top) * metersPerUnit);
	widthM = Math.max(widthM, heightM / MAX_ASPECT);
	heightM = Math.max(heightM, widthM / MAX_ASPECT);

	const longestM = Math.max(widthM, heightM);
	const longestPx = Math.min(MAX_SIDE_PX, Math.max(MIN_SIDE_PX, longestM * PIXELS_PER_METER));
	const pixelsPerMeter = longestPx / longestM;
	const scale = metersPerUnit * pixelsPerMeter;
	const width = Math.round(widthM * pixelsPerMeter);
	const height = Math.round(heightM * pixelsPerMeter);
	const originX = ((left + right) / 2) * scale - width / 2;
	const originY = ((top + bottom) / 2) * scale - height / 2;

	return {
		width,
		height,
		pixelsPerMeter,
		scale,
		originX,
		originY,
		toPixel: (latLng: Readonly<Point>): Point => {
			const [x, y] = mercator(latLng);
			return [x * scale - originX, y * scale - originY];
		},
		toLatLng: (x: number, y: number): Point =>
			fromMercator([(x + originX) / scale, (y + originY) / scale])
	};
}

type Frame = ReturnType<typeof createFrame>;

function isInside([x, y]: Point, shape: ReadonlyArray<Point>): boolean {
	let inside = false;
	shape.forEach(([x1, y1], i) => {
		const [x2, y2] = shape[(i + 1) % shape.length];
		if (y1 > y !== y2 > y && x < ((x2 - x1) * (y - y1)) / (y2 - y1) + x1) inside = !inside;
	});
	return inside;
}

/** Remembers which parts have a map, so that nothing hidden is downloaded. */
function createCoverage({ width, height }: Frame) {
	let empty: Point[] = [];
	for (let row = 0; row <= COVERAGE_STEPS; row++) {
		for (let column = 0; column <= COVERAGE_STEPS; column++) {
			empty.push([(column / COVERAGE_STEPS) * width, (row / COVERAGE_STEPS) * height]);
		}
	}
	const isIn = (point: Point, shapes: ReadonlyArray<Point>[]) =>
		shapes.every((shape) => isInside(point, shape));
	return {
		/** True when some part of the area common to the shapes has no map yet. */
		isNeeded: (...shapes: ReadonlyArray<Point>[]) => empty.some((point) => isIn(point, shapes)),
		fill: (...shapes: ReadonlyArray<Point>[]) => {
			empty = empty.filter((point) => !isIn(point, shapes));
		}
	};
}

/** Loads the picture, or gives null when it can't be loaded. */
function loadImage(url: string, signal?: AbortSignal): Promise<HTMLImageElement | null> {
	return new Promise((resolve) => {
		const image = new Image();
		const finish = (result: HTMLImageElement | null) => {
			clearTimeout(timeout);
			signal?.removeEventListener('abort', cancel);
			image.onload = null;
			image.onerror = null;
			if (!result) image.removeAttribute('src');
			resolve(result);
		};
		const cancel = () => finish(null);
		const timeout = setTimeout(cancel, TILE_TIMEOUT_MS);
		signal?.addEventListener('abort', cancel);
		image.onload = () => finish(image);
		image.onerror = cancel;
		// Without this the browser refuses to save a canvas with other sites' tiles.
		image.crossOrigin = 'anonymous';
		image.src = url;
	});
}

/** Loads a few pictures at a time and lets go of each one once it is drawn. */
async function drawImages<T>(
	items: T[],
	getUrl: (item: T) => string,
	draw: (image: HTMLImageElement, item: T) => void,
	signal?: AbortSignal
): Promise<void> {
	const queue = [...items];
	const worker = async () => {
		for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
			signal?.throwIfAborted();
			const image = await loadImage(getUrl(item), signal);
			if (!image) continue;
			draw(image, item);
			// Safari otherwise keeps the unpacked picture for a long time.
			image.removeAttribute('src');
		}
	};
	await Promise.all(Array.from({ length: PARALLEL_DOWNLOADS }, worker));
	signal?.throwIfAborted();
}

function tracePath(context: CanvasRenderingContext2D, points: ReadonlyArray<Point>) {
	points.forEach(([x, y], i) => (i === 0 ? context.moveTo(x, y) : context.lineTo(x, y)));
}

async function drawOmap(
	context: CanvasRenderingContext2D,
	frame: Frame,
	coverage: ReturnType<typeof createCoverage>,
	{ id, projection, outline }: CourseImageOmap,
	signal?: AbortSignal
) {
	const corner = (px: number, py: number) => frame.toPixel(projection.toLatLng(px, py));
	const tileShape = (tile: OmapsTile): Point[] => {
		const { left, top, right, bottom } = omapsTileRect(projection, tile);
		return [corner(left, top), corner(right, top), corner(right, bottom), corner(left, bottom)];
	};
	const outlineShape =
		outline && outline.length >= 3 ? outline.map(([lat, lng]) => frame.toPixel([lat, lng])) : null;
	const shapes = (tile: OmapsTile) =>
		outlineShape ? [tileShape(tile), outlineShape] : [tileShape(tile)];

	const corners = [
		frame.toLatLng(0, 0),
		frame.toLatLng(frame.width, 0),
		frame.toLatLng(frame.width, frame.height),
		frame.toLatLng(0, frame.height)
	];
	const zoom = omapsTileZoom(projection, frame.pixelsPerMeter);
	const tiles = omapsTilesInArea(projection, zoom, corners).filter((tile) =>
		coverage.isNeeded(...shapes(tile))
	);

	await drawImages(
		tiles,
		(tile) => omapsTileUrl(id, tile),
		(image, tile) => {
			const [topLeft, topRight, , bottomLeft] = tileShape(tile);
			const { naturalWidth, naturalHeight } = image;
			context.save();
			if (outlineShape) {
				context.beginPath();
				tracePath(context, outlineShape);
				context.clip();
			}
			context.transform(
				(topRight[0] - topLeft[0]) / naturalWidth,
				(topRight[1] - topLeft[1]) / naturalWidth,
				(bottomLeft[0] - topLeft[0]) / naturalHeight,
				(bottomLeft[1] - topLeft[1]) / naturalHeight,
				topLeft[0],
				topLeft[1]
			);
			// Slightly too large, or thin gaps show between the tiles.
			context.drawImage(image, -0.5, -0.5, naturalWidth + 1, naturalHeight + 1);
			context.restore();
			coverage.fill(...shapes(tile));
		},
		signal
	);
}

async function drawBackground(
	context: CanvasRenderingContext2D,
	frame: Frame,
	coverage: ReturnType<typeof createCoverage>,
	{ tileUrl, maxZoom = BACKGROUND_MAX_ZOOM, outline }: CourseImageBackground,
	signal?: AbortSignal
) {
	const zoom = Math.min(maxZoom, Math.round(Math.log2(frame.scale / BACKGROUND_TILE_PX)));
	const side = frame.scale / 2 ** zoom;
	const outlineShape = outline?.map((latLng) => frame.toPixel(latLng));
	const tiles: { x: number; y: number; left: number; top: number; shapes: Point[][] }[] = [];
	for (let y = Math.floor(frame.originY / side); y * side < frame.originY + frame.height; y++) {
		for (let x = Math.floor(frame.originX / side); x * side < frame.originX + frame.width; x++) {
			const left = x * side - frame.originX;
			const top = y * side - frame.originY;
			const shape: Point[] = [
				[left, top],
				[left + side, top],
				[left + side, top + side],
				[left, top + side]
			];
			const shapes = outlineShape ? [shape, outlineShape] : [shape];
			if (coverage.isNeeded(...shapes)) tiles.push({ x, y, left, top, shapes });
		}
	}
	await drawImages(
		tiles,
		({ x, y }) => tileUrl(zoom, x, y),
		(image, { left, top, shapes }) => {
			context.drawImage(image, left, top, side + 0.5, side + 0.5);
			coverage.fill(...shapes);
		},
		signal
	);
}

/** `unit` is the size of one CSS pixel on the phone's map, in image pixels. */
function drawCourse(
	context: CanvasRenderingContext2D,
	frame: Frame,
	course: OrienteeringCourse,
	unit: number
) {
	const points = course.route.map(frame.toPixel);
	const last = points.length - 1;
	const radius = (index: number) => (index === 0 ? 16 : index === last ? 17 : 12) * unit;

	context.strokeStyle = COURSE_COLOR;
	context.lineWidth = 3 * unit;
	context.lineJoin = 'round';
	context.beginPath();
	for (let i = 0; i < last; i++) {
		const [[x1, y1], [x2, y2]] = [points[i], points[i + 1]];
		const length = Math.hypot(x2 - x1, y2 - y1);
		// The line stops at the symbols. Skip it when they touch each other.
		if (length <= radius(i) + radius(i + 1)) continue;
		const [ux, uy] = [(x2 - x1) / length, (y2 - y1) / length];
		context.moveTo(x1 + ux * radius(i), y1 + uy * radius(i));
		context.lineTo(x2 - ux * radius(i + 1), y2 - uy * radius(i + 1));
	}

	const circle = ([x, y]: Point, r: number) => {
		context.moveTo(x + r, y);
		context.arc(x, y, r, 0, 2 * Math.PI);
	};
	const [startX, startY] = points[0];
	tracePath(
		context,
		[-90, 30, 150].map((degrees): Point => {
			const angle = (degrees * Math.PI) / 180;
			return [startX + Math.cos(angle) * radius(0), startY + Math.sin(angle) * radius(0)];
		})
	);
	context.closePath();
	for (const control of course.controls)
		circle(frame.toPixel([control.lat, control.lng]), radius(1));
	circle(points[last], radius(last));
	circle(points[last], 10 * unit);
	context.stroke();
}

function drawControlNumbers(
	context: CanvasRenderingContext2D,
	frame: Frame,
	course: OrienteeringCourse,
	unit: number
) {
	context.font = `700 ${20 * unit}px system-ui, sans-serif`;
	context.textAlign = 'left';
	context.textBaseline = 'middle';
	context.lineJoin = 'round';
	context.lineWidth = 4 * unit;
	context.strokeStyle = 'white';
	context.fillStyle = COURSE_COLOR;
	for (const control of course.controls) {
		const [x, y] = frame.toPixel([control.lat, control.lng]);
		context.strokeText(String(control.index), x + 18 * unit, y);
		context.fillText(String(control.index), x + 18 * unit, y);
	}
}

function drawTrack(
	context: CanvasRenderingContext2D,
	frame: Frame,
	track: RunTrackLines,
	unit: number
) {
	context.lineCap = 'round';
	context.lineJoin = 'round';
	const stroke = (lines: RunTrackLines[number], color: string, width: number) => {
		context.beginPath();
		for (const line of lines)
			tracePath(
				context,
				line.map(([lat, lng]) => frame.toPixel([lat, lng]))
			);
		context.strokeStyle = color;
		context.lineWidth = width * unit;
		context.stroke();
	};
	stroke(track.flat(), TRACK_OUTLINE_COLOR, 5.5);
	track.forEach((lines, i) => stroke(lines, SPEED_COLORS[i].color, 3.5));
}

function drawFooter(
	context: CanvasRenderingContext2D,
	{ width, height }: Frame,
	footerHeight: number,
	{ title, attribution }: CourseImageOptions
) {
	const unit = footerHeight / 100;
	const padding = 24 * unit;
	context.fillStyle = 'white';
	context.fillRect(0, height, width, footerHeight);
	context.textBaseline = 'middle';
	context.textAlign = 'left';

	const text = (value: string, x: number, y: number, size: number, weight: number) => {
		context.font = `${weight} ${size * unit}px system-ui, sans-serif`;
		context.fillText(value, x, y);
		return x + context.measureText(value).width;
	};
	context.fillStyle = '#111827';
	text(title, padding, height + 28 * unit, 26, 700);

	let x = padding;
	const legendY = height + 60 * unit;
	SPEED_COLORS.forEach(({ minKmh, color }, i) => {
		context.fillStyle = color;
		context.fillRect(x, legendY - 5 * unit, 26 * unit, 10 * unit);
		context.fillStyle = '#374151';
		const label = i === 0 ? `<${SPEED_COLORS[1].minKmh}` : `${minKmh}+`;
		x = text(label, x + 32 * unit, legendY, 18, 500) + 16 * unit;
	});
	text('km/h', x, legendY, 18, 500);

	context.fillStyle = '#6b7280';
	text(attribution, padding, height + 85 * unit, 14, 400);
}

/** The finished picture as a JPEG file. */
export async function createCourseImage(options: CourseImageOptions): Promise<Blob> {
	const { course, track, bounds, omaps, backgrounds, signal } = options;
	const frame = createFrame(bounds);
	// The footer is laid out for a width of 640 units.
	const footerHeight = Math.round((frame.width / 640) * 100);
	const canvas = document.createElement('canvas');
	canvas.width = frame.width;
	canvas.height = frame.height + footerHeight;
	try {
		const context = canvas.getContext('2d');
		if (!context) throw new Error('This browser can not draw the image.');
		context.imageSmoothingQuality = 'high';

		// From the top map and down, so that hidden maps don't have to be loaded.
		context.globalCompositeOperation = 'destination-over';
		const coverage = createCoverage(frame);
		for (const omap of omaps) await drawOmap(context, frame, coverage, omap, signal);
		for (const background of backgrounds) {
			await drawBackground(context, frame, coverage, background, signal);
		}
		context.fillStyle = 'white';
		context.fillRect(0, 0, frame.width, frame.height);

		context.globalCompositeOperation = 'source-over';
		const unit = Math.max(frame.width, frame.height) / 1000;
		drawCourse(context, frame, course, unit);
		drawTrack(context, frame, track, unit);
		drawControlNumbers(context, frame, course, unit);
		drawFooter(context, frame, footerHeight, options);

		const blob = await new Promise<Blob | null>((resolve) =>
			canvas.toBlob(resolve, 'image/jpeg', 0.9)
		);
		signal?.throwIfAborted();
		if (!blob) throw new Error('The image could not be saved.');
		return blob;
	} finally {
		// Gives the memory back at once on iPhones.
		canvas.width = 0;
		canvas.height = 0;
	}
}
