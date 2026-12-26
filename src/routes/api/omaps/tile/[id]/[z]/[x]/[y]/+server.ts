import { error } from '@sveltejs/kit';
import { randomUUID } from 'node:crypto';
import { rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { OMAPS_MAX_TILE_ZOOM, OMAPS_TILE_SIZE } from '$lib/omapsTiles';
import type { RequestHandler } from './$types';

/**
 * Cuts one tile out of an Omaps map image.
 *
 * The original images are up to 260 megapixels. A phone has to unpack a whole
 * image (4 bytes per pixel) to show any part of it, which made iOS kill and
 * reload the page. See `$lib/omapsTiles` for how the tiles are numbered.
 */
const OMAPS_IMAGE_BASE_URL = 'https://www.omaps.net/se/Home/MapImage';
const MAX_SOURCE_BYTES = 150 * 1024 * 1024;
const MAX_SOURCE_PIXELS = 600_000_000;
// The function's temporary disk holds 500 MB.
const MAX_CACHED_BYTES = 300 * 1024 * 1024;
const MAX_PARALLEL_TILES = 2;

export const config = { maxDuration: 60 };

sharp.cache(false);

type Source = { path: string; bytes: number; width: number; height: number };

// Neighbouring tiles are requested together, so keep the original for a while.
const sources = new Map<string, Promise<Source>>();
// How many tiles are being cut from each file, which must not be deleted then.
const inUse = new Map<string, number>();

async function downloadSource(id: string): Promise<Source> {
	const response = await fetch(`${OMAPS_IMAGE_BASE_URL}/${id}`, {
		headers: { accept: 'image/*' },
		signal: AbortSignal.timeout(45_000)
	});
	if (!response.ok) throw new Error(`Omaps image request failed (${response.status})`);
	if (Number(response.headers.get('content-length') ?? 0) > MAX_SOURCE_BYTES) {
		throw new Error('Omaps image is too large');
	}
	const data = Buffer.from(await response.arrayBuffer());
	const { width, height } = await sharp(data, { limitInputPixels: MAX_SOURCE_PIXELS }).metadata();

	const path = join(tmpdir(), `omaps-${id}`);
	const partial = `${path}-${randomUUID()}`;
	await writeFile(partial, data);
	await rename(partial, path);
	return { path, bytes: data.byteLength, width, height };
}

async function dropOldSources(): Promise<void> {
	let total = 0;
	for (const [id, pending] of [...sources].reverse()) {
		// Skip the ones that are still downloading.
		const source = await Promise.race([pending, null]).catch(() => null);
		if (!source) continue;
		total += source.bytes;
		if (total <= MAX_CACHED_BYTES || inUse.has(id)) continue;
		sources.delete(id);
		await rm(source.path, { force: true });
	}
}

async function getSource(id: string): Promise<Source> {
	const cached = sources.get(id);
	if (cached) {
		// Move to the end: the first entries are the ones to drop.
		sources.delete(id);
		sources.set(id, cached);
		const source = await cached;
		if (await stat(source.path).catch(() => null)) return source;
	}
	const pending = downloadSource(id);
	sources.set(id, pending);
	try {
		return await pending;
	} catch (err) {
		if (sources.get(id) === pending) sources.delete(id);
		throw err;
	}
}

// Unpacking takes a lot of memory and CPU, so do a few tiles at a time.
let running = 0;
const waiting: (() => void)[] = [];

async function withSlot<T>(work: () => Promise<T>): Promise<T> {
	if (running >= MAX_PARALLEL_TILES) await new Promise<void>((resolve) => waiting.push(resolve));
	else running += 1;
	try {
		return await work();
	} finally {
		// Hand the slot straight to the next one in line, if any.
		const next = waiting.shift();
		if (next) next();
		else running -= 1;
	}
}

/** The tile as WebP, or null when it lies outside the image. */
async function renderTile(source: Source, z: number, x: number, y: number) {
	const image = sharp(source.path, {
		limitInputPixels: MAX_SOURCE_PIXELS,
		sequentialRead: true
	});
	const longest = Math.max(source.width, source.height);
	const scale = Math.min(1, (OMAPS_TILE_SIZE * 2 ** z) / longest);
	const width = Math.max(1, Math.round(source.width * scale));
	const height = Math.max(1, Math.round(source.height * scale));
	const side = Math.max(width, height) / 2 ** z;
	const left = Math.round(x * side);
	const top = Math.round(y * side);
	const right = Math.min(width, Math.round((x + 1) * side));
	const bottom = Math.min(height, Math.round((y + 1) * side));
	if (right <= left || bottom <= top) return null;

	if (scale < 1) image.resize(width, height, { fit: 'fill' });
	return image
		.extract({ left, top, width: right - left, height: bottom - top })
		.webp({ quality: 85, effort: 2 })
		.toBuffer();
}

export const GET: RequestHandler = async ({ params }) => {
	const { id } = params;
	if (!/^\d{1,10}$/.test(id) || ![params.z, params.x, params.y].every((v) => /^\d{1,3}$/.test(v))) {
		error(400, 'Invalid tile');
	}
	const [z, x, y] = [params.z, params.x, params.y].map(Number);
	if (z > OMAPS_MAX_TILE_ZOOM || x >= 2 ** z || y >= 2 ** z) error(400, 'Invalid tile');

	let tile: Buffer | null;
	inUse.set(id, (inUse.get(id) ?? 0) + 1);
	try {
		const source = await getSource(id);
		tile = await withSlot(() => renderTile(source, z, x, y));
	} catch (err) {
		console.error(`Omaps tile ${id}/${z}/${x}/${y} failed:`, err);
		error(502, 'Failed to load Omaps map tile');
	} finally {
		const users = (inUse.get(id) ?? 1) - 1;
		if (users > 0) inUse.set(id, users);
		else inUse.delete(id);
	}
	await dropOldSources();
	if (!tile) error(404, 'Tile is outside the map');

	return new Response(new Uint8Array(tile), {
		headers: {
			'content-type': 'image/webp',
			// Kept by the phone for a week and by the CDN for a month, so that
			// omaps.net and the image work are only needed the first time.
			'cache-control': 'public, max-age=604800, s-maxage=2592000'
		}
	});
};
