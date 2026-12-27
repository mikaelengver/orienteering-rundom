<script lang="ts">
	import { onDestroy } from 'svelte';
	import { SPEED_COLORS } from '$lib/runTrack';

	let {
		summary,
		createImage,
		onClose
	}: {
		summary: string;
		createImage: (signal: AbortSignal) => Promise<Blob>;
		onClose: () => void;
	} = $props();

	let isCreating = $state(false);
	let failure: string | null = $state(null);
	let image = $state<{ file: File; url: string } | null>(null);
	const abort = new AbortController();

	const canShare = $derived(image !== null && !!navigator.canShare?.({ files: [image.file] }));

	async function handleCreate() {
		isCreating = true;
		failure = null;
		try {
			const blob = await createImage(abort.signal);
			if (abort.signal.aborted) return;
			const name = `orienteering-${new Date().toLocaleDateString('sv-SE')}.jpg`;
			const file = new File([blob], name, { type: blob.type });
			image = { file, url: URL.createObjectURL(file) };
		} catch (err) {
			if (abort.signal.aborted) return;
			console.error('Course image failed:', err);
			failure = 'Could not create the image. Try again.';
		} finally {
			isCreating = false;
		}
	}

	// Sharing has to start right from a tap, so it can't follow on creating.
	async function handleShare() {
		if (!image) return;
		failure = null;
		try {
			await navigator.share({ files: [image.file] });
		} catch (err) {
			// AbortError: the user closed the share menu.
			if (err instanceof DOMException && err.name === 'AbortError') return;
			failure = 'Could not share. Press and hold the image to save it.';
		}
	}

	function closeImage() {
		if (image) URL.revokeObjectURL(image.url);
		image = null;
		failure = null;
	}

	onDestroy(() => {
		abort.abort();
		if (image) URL.revokeObjectURL(image.url);
	});
</script>

<p class="text-center text-2xl font-bold text-green-700">Course completed! 🎉</p>
<p class="text-center text-base font-semibold text-gray-700 tabular-nums">{summary}</p>
<div
	class="mt-2 flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-xs font-medium text-gray-700"
>
	{#each SPEED_COLORS as { minKmh, color }, i (color)}
		<span class="flex items-center gap-1">
			<span class="h-1.5 w-4 rounded-full" style:background-color={color}></span>
			{i === 0 ? `<${SPEED_COLORS[1].minKmh}` : `${minKmh}+`}
		</span>
	{/each}
	<span>km/h</span>
</div>
{#if failure && !image}
	<p class="mt-2 text-center text-sm font-semibold text-red-600" role="alert">{failure}</p>
{/if}
<div class="mt-3 flex gap-2">
	<button
		type="button"
		onclick={handleCreate}
		disabled={isCreating}
		class="flex-1 rounded-xl bg-pink-600 py-4 text-lg font-bold text-white disabled:bg-pink-300"
	>
		{isCreating ? 'Creating image…' : 'Create image'}
	</button>
	<button
		type="button"
		onclick={onClose}
		class="rounded-xl bg-gray-200 px-6 text-base font-semibold text-gray-800"
	>
		Close
	</button>
</div>

{#if image}
	<dialog
		{@attach (dialog) => dialog.showModal()}
		onclose={closeImage}
		class="preview m-0 flex h-dvh max-h-none w-screen max-w-none flex-col gap-3 bg-gray-900 px-4"
		aria-label="Image of the course"
	>
		<img
			src={image.url}
			alt="The course with your track on the map"
			class="min-h-0 flex-1 object-contain"
		/>
		{#if failure}
			<p class="text-center text-sm font-semibold text-red-300" role="alert">{failure}</p>
		{/if}
		<div class="flex gap-2">
			{#if canShare}
				<button
					type="button"
					onclick={handleShare}
					class="flex-1 rounded-xl bg-pink-600 py-4 text-lg font-bold text-white"
				>
					Share or save
				</button>
			{:else}
				<a
					href={image.url}
					download={image.file.name}
					rel="external"
					class="flex-1 rounded-xl bg-pink-600 py-4 text-center text-lg font-bold text-white"
				>
					Download
				</a>
			{/if}
			<button
				type="button"
				onclick={closeImage}
				class="rounded-xl bg-gray-700 px-6 text-base font-semibold text-white"
			>
				Back
			</button>
		</div>
	</dialog>
{/if}

<style>
	.preview {
		padding-top: max(1rem, env(safe-area-inset-top));
		padding-bottom: max(1rem, env(safe-area-inset-bottom));
	}
</style>
