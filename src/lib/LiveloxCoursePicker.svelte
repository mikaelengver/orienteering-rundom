<script lang="ts">
	import { onMount } from 'svelte';
	import type { OrienteeringCourse } from '$lib/courseGenerator';
	import {
		parseIofCourses,
		type LiveloxCourse,
		type LiveloxEvent
	} from '$lib/livelox';

	let {
		getPosition,
		onselect
	}: {
		getPosition: () => Promise<{ lat: number; lng: number }>;
		onselect: (course: OrienteeringCourse) => void;
	} = $props();

	let events: LiveloxEvent[] = $state([]);
	let courses: LiveloxCourse[] = $state([]);
	let selectedEvent: LiveloxEvent | null = $state(null);
	let status: string | null = $state(null);

	async function request(url: string): Promise<Response> {
		const response = await fetch(url);
		if (!response.ok) throw new Error('Livelox did not answer. Try again in a while.');
		return response;
	}

	async function loadEvents() {
		status = 'Finding your position…';
		let position: { lat: number; lng: number };
		try {
			position = await getPosition();
		} catch {
			status = 'Could not get your position. Enable location access and try again.';
			return;
		}
		try {
			status = 'Finding courses nearby…';
			// About 1 km precision is enough here, and lets nearby searches share a cached answer.
			const query = `lat=${position.lat.toFixed(2)}&lng=${position.lng.toFixed(2)}`;
			const response = await request(`/api/livelox/events?${query}`);
			events = (await response.json()).events;
			status = events.length ? null : 'No Livelox events within 10 km in the past year.';
		} catch (err) {
			status = err instanceof Error ? err.message : 'Could not load events';
		}
	}

	async function openEvent(event: LiveloxEvent) {
		selectedEvent = event;
		courses = [];
		status = 'Loading courses…';
		try {
			const response = await request(`/api/livelox/courses/${event.id}`);
			const loaded = parseIofCourses(await response.text(), event.id);
			if (selectedEvent?.id !== event.id) return;
			courses = loaded;
			status = courses.length ? null : 'This event has no courses that can be used.';
		} catch (err) {
			if (selectedEvent?.id !== event.id) return;
			status = err instanceof Error ? err.message : 'Could not load courses';
		}
	}

	function closeEvent() {
		selectedEvent = null;
		status = null;
	}

	function describeEvent(event: LiveloxEvent): string {
		const date = event.start ? new Date(event.start).toLocaleDateString() : '';
		return [date, event.organisers.join(', ')].filter(Boolean).join(' · ');
	}

	function describeCourse({ course, classNames }: LiveloxCourse): string {
		const length = `${(course.totalDistance / 1000).toFixed(1)} km`;
		return [length, `${course.controls.length} controls`, classNames.join(', ')]
			.filter(Boolean)
			.join(' · ');
	}

	onMount(loadEvents);
</script>

{#if selectedEvent}
	<div class="flex items-center gap-3">
		<button type="button" class="font-semibold text-blue-600" onclick={closeEvent}>‹ Back</button>
		<strong class="truncate text-gray-800">{selectedEvent.name}</strong>
	</div>
{/if}
{#if status}
	<p class="text-gray-600" role="status">{status}</p>
{/if}
<ul class="max-h-[45vh] divide-y divide-gray-200 overflow-y-auto">
	{#if selectedEvent}
		{#each courses as item, i (i)}
			<li>
				<button
					type="button"
					class="w-full py-3 text-left hover:bg-gray-50"
					onclick={() => onselect(item.course)}
				>
					<span class="block font-medium text-gray-800">{item.name}</span>
					<span class="block text-sm text-gray-500">{describeCourse(item)}</span>
				</button>
			</li>
		{/each}
	{:else}
		{#each events as event (event.id)}
			<li>
				<button
					type="button"
					class="w-full py-3 text-left hover:bg-gray-50"
					onclick={() => openEvent(event)}
				>
					<span class="block font-medium text-gray-800">{event.name}</span>
					<span class="block text-sm text-gray-500">{describeEvent(event)}</span>
				</button>
			</li>
		{/each}
	{/if}
</ul>
<p class="text-xs text-gray-500">
	Courses from <a class="underline" href="https://www.livelox.com" target="_blank" rel="noreferrer"
		>Livelox</a
	>
</p>
