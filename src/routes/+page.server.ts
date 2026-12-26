import { isLiveloxEnabled } from '$lib/server/livelox';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = () => ({ liveloxEnabled: isLiveloxEnabled() });
