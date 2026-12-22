import { json } from '@sveltejs/kit';
import { fetchLivelox, isLiveloxEnabled } from '$lib/server/livelox';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ params, fetch }) => {
	if (!isLiveloxEnabled()) {
		return json({ error: 'Livelox is not connected' }, { status: 503 });
	}
	if (!/^\d+$/.test(params.eventId)) {
		return json({ error: 'Invalid event id' }, { status: 400 });
	}

	try {
		// No projectionEpsgCode, so control positions are WGS84.
		const upstream = await fetchLivelox(fetch, '/orienteering/courses/iofxml', {
			eventId: params.eventId,
			includeControls: 'true',
			includeClasses: 'true',
			includeClassConnections: 'true'
		});
		if (upstream.status === 404) {
			return json(
				{ error: 'Livelox has no published courses for this event.' },
				{ status: 404 }
			);
		}
		if (!upstream.ok) {
			return json({ error: `Livelox request failed (${upstream.status})` }, { status: 502 });
		}
		return new Response(await upstream.text(), {
			headers: {
				'content-type': 'application/xml; charset=utf-8',
				'cache-control': 'public, max-age=3600, s-maxage=86400'
			}
		});
	} catch {
		return json({ error: 'Could not reach Livelox' }, { status: 502 });
	}
};
