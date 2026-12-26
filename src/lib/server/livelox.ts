import { env } from '$env/dynamic/private';

// The official Livelox API: https://www.livelox.com/Documentation/Api
// Access needs an API key issued by Livelox. It must stay on the server.
// Livelox forbids scraping, so do not replace this with its website endpoints.
const LIVELOX_API_URL = 'https://api.livelox.com';

export function isLiveloxEnabled(): boolean {
	return Boolean(env.LIVELOX_API_KEY);
}

export async function fetchLivelox(
	fetchFn: typeof fetch,
	path: string,
	params: Record<string, string>
): Promise<Response> {
	const url = new URL(path, env.LIVELOX_API_URL || LIVELOX_API_URL);
	url.search = new URLSearchParams(params).toString();
	return fetchFn(url, {
		headers: { ApiKey: env.LIVELOX_API_KEY ?? '' },
		signal: AbortSignal.timeout(15000)
	});
}
