import { json } from '@sveltejs/kit';
import { parseLiveloxEvents } from '$lib/livelox';
import { fetchLivelox, isLiveloxEnabled } from '$lib/server/livelox';
import type { RequestHandler } from './$types';

const SEARCH_RADIUS_M = 10000;
const SEARCH_DAYS = 365;
const MAX_EVENTS = 30;

function parseCoordinate(value: string | null, limit: number): number | null {
	if (!value) return null;
	const number = Number(value);
	return Number.isFinite(number) && Math.abs(number) <= limit ? number : null;
}

export const GET: RequestHandler = async ({ url, fetch }) => {
	if (!isLiveloxEnabled()) {
		return json({ error: 'Livelox is not connected' }, { status: 503 });
	}

	const lat = parseCoordinate(url.searchParams.get('lat'), 90);
	const lng = parseCoordinate(url.searchParams.get('lng'), 180);
	if (lat === null || lng === null) {
		return json({ error: 'Invalid position' }, { status: 400 });
	}

	const now = new Date();
	const from = new Date(now.getTime() - SEARCH_DAYS * 24 * 60 * 60 * 1000);
	const formatTime = (date: Date) => date.toISOString().replace(/\.\d+Z$/, 'Z');

	try {
		const upstream = await fetchLivelox(fetch, '/events', {
			latitude: String(lat),
			longitude: String(lng),
			radius: String(SEARCH_RADIUS_M),
			from: formatTime(from),
			to: formatTime(now),
			onlySearchable: 'true',
			onlyPublished: 'true',
			onlyHavingValidMapAndCourses: 'true',
			includeClasses: 'false',
			includeProperties: 'false',
			sorting: 'distance:ascending',
			paging: `0:${MAX_EVENTS}`
		});
		if (!upstream.ok) {
			return json({ error: `Livelox request failed (${upstream.status})` }, { status: 502 });
		}
		return json(
			{ events: parseLiveloxEvents(await upstream.json()) },
			{ headers: { 'cache-control': 'public, max-age=600, s-maxage=3600' } }
		);
	} catch {
		return json({ error: 'Could not reach Livelox' }, { status: 502 });
	}
};
