import {
	getDistance,
	type ControlPoint,
	type OrienteeringCourse
} from '$lib/courseGenerator';

export interface LiveloxEvent {
	id: number;
	name: string;
	start: string | null;
	organisers: string[];
}

export interface LiveloxCourse {
	name: string;
	classNames: string[];
	course: OrienteeringCourse;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null;
}

/**
 * Read the event list from GET /events. Livelox documents the query but not the
 * response, so field names follow its documented event object and entries that
 * don't match are skipped.
 */
export function parseLiveloxEvents(payload: unknown): LiveloxEvent[] {
	const list = Array.isArray(payload)
		? payload
		: isRecord(payload) && Array.isArray(payload.events)
			? payload.events
			: null;
	if (!list) throw new Error('Unexpected event list from Livelox');

	return list.flatMap((item: unknown) => {
		if (!isRecord(item)) return [];
		const id = Number(item.id);
		if (!Number.isInteger(id) || id <= 0 || typeof item.name !== 'string') return [];
		const interval = isRecord(item.timeInterval) ? item.timeInterval : null;
		const organisers = Array.isArray(item.organisers) ? item.organisers : [];
		return [
			{
				id,
				name: item.name,
				start: typeof interval?.start === 'string' ? interval.start : null,
				organisers: organisers.flatMap((organiser: unknown) =>
					isRecord(organiser) && typeof organiser.name === 'string' ? [organiser.name] : []
				)
			}
		];
	});
}

/** Read the event id from a Livelox event link, or from the bare id. */
export function parseLiveloxEventId(input: string): number | null {
	const match =
		/^\s*(\d+)\s*$/.exec(input) ??
		/livelox\.com\/Events\/Show\/(\d+)(?![^/?#\s])/i.exec(input);
	const id = Number(match?.[1]);
	return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function childElements(parent: Element, name: string): Element[] {
	return Array.from(parent.children).filter((child) => child.localName === name);
}

function childText(parent: Element, name: string): string {
	return childElements(parent, name)[0]?.textContent?.trim() ?? '';
}

/**
 * Read the runnable courses from an IOF XML 3.0 CourseData document. A course is
 * left out when a control has no position, since the order would be wrong without it.
 */
export function parseIofCourses(
	xml: string,
	eventId: number
): { eventName: string; courses: LiveloxCourse[] } {
	const doc = new DOMParser().parseFromString(xml, 'application/xml');
	if (doc.getElementsByTagName('parsererror').length > 0) {
		throw new Error('Could not read the courses from Livelox');
	}

	const result: LiveloxCourse[] = [];
	for (const race of Array.from(doc.getElementsByTagNameNS('*', 'RaceCourseData'))) {
		const positions = new Map<string, { lat: number; lng: number }>();
		for (const control of childElements(race, 'Control')) {
			const position = childElements(control, 'Position')[0];
			const lat = parseFloat(position?.getAttribute('lat') ?? '');
			const lng = parseFloat(position?.getAttribute('lng') ?? '');
			if (Number.isFinite(lat) && Number.isFinite(lng)) {
				positions.set(childText(control, 'Id'), { lat, lng });
			}
		}

		const classNames = new Map<string, string[]>();
		for (const assignment of childElements(race, 'ClassCourseAssignment')) {
			const courseName = childText(assignment, 'CourseName');
			const className = childText(assignment, 'ClassName');
			if (!className) continue;
			classNames.set(courseName, [...(classNames.get(courseName) ?? []), className]);
		}

		for (const element of childElements(race, 'Course')) {
			const codes = childElements(element, 'CourseControl').map((item) =>
				childText(item, 'Control')
			);
			const points = codes.flatMap((code) => positions.get(code) ?? []);
			// Start, at least one control and finish.
			if (points.length < 3 || points.length !== codes.length) continue;

			const last = points.length - 1;
			const controls: ControlPoint[] = points
				.slice(1, last)
				.map((point, i) => ({ ...point, name: `Control ${i + 1} (${codes[i + 1]})`, index: i + 1 }));
			let totalDistance = 0;
			for (let i = 1; i < points.length; i += 1) {
				const [from, to] = [points[i - 1], points[i]];
				totalDistance += getDistance(from.lat, from.lng, to.lat, to.lng);
			}

			const name = childText(element, 'Name');
			result.push({
				name,
				classNames: classNames.get(name) ?? [],
				course: {
					startPoint: { ...points[0], name: 'Start', index: 0 },
					controls,
					goalPoint: { ...points[last], name: 'Goal', index: last },
					totalDistance,
					route: points.map(({ lat, lng }) => [lat, lng]),
					liveloxEventId: eventId
				}
			});
		}
	}
	const event = doc.getElementsByTagNameNS('*', 'Event')[0];
	return { eventName: event ? childText(event, 'Name') : '', courses: result };
}
