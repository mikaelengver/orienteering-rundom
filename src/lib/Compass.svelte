<script lang="ts">
	import { onMount } from 'svelte';

	// Safari's compass additions, which are missing from the DOM types.
	type CompassEvent = DeviceOrientationEvent & {
		webkitCompassHeading?: number;
		webkitCompassAccuracy?: number;
	};
	type OrientationEventClass = typeof DeviceOrientationEvent & {
		requestPermission?: () => Promise<'granted' | 'denied'>;
	};

	let {
		onDenied = () => {},
		controlHeading = null
	}: {
		onDenied?: () => void;
		/** Direction to the next control, in degrees from magnetic north. */
		controlHeading?: number | null;
	} = $props();

	const TICKS = Array.from({ length: 24 }, (_, i) => i * 15);
	const LABELS = [
		{ text: 'N', deg: 0 },
		{ text: 'E', deg: 90 },
		{ text: 'S', deg: 180 },
		{ text: 'W', deg: 270 }
	];
	const DIRECTIONS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];

	let supported = $state(false);
	// Unwrapped, so that passing north turns the dial 2° and not 358° back.
	let rotation: number | null = $state(null);
	const heading = $derived(rotation === null ? null : ((Math.round(rotation) % 360) + 360) % 360);
	let listening = false;

	function readHeading(event: CompassEvent): number | null {
		let value: number;
		if (typeof event.webkitCompassHeading === 'number') {
			// Safari reports a negative accuracy while the compass is not calibrated.
			if ((event.webkitCompassAccuracy ?? 0) < 0) return null;
			value = event.webkitCompassHeading;
		} else if (event.absolute && event.alpha !== null) {
			value = 360 - event.alpha;
		} else {
			return null;
		}
		// The sensor describes the top of the phone; correct for a turned screen.
		return value + (window.screen.orientation?.angle ?? 0);
	}

	function handleOrientation(event: Event) {
		const next = readHeading(event as CompassEvent);
		if (next === null || !Number.isFinite(next)) return;
		if (rotation === null) {
			rotation = next;
			return;
		}
		const turn = ((((next - rotation) % 360) + 540) % 360) - 180;
		// Skip sensor jitter that would not be visible.
		if (Math.abs(turn) >= 0.3) rotation += turn;
	}

	function listen() {
		if (listening) return;
		listening = true;
		window.addEventListener('deviceorientationabsolute', handleOrientation);
		window.addEventListener('deviceorientation', handleOrientation);
	}

	/** Must be called from a tap: iPhones ask for permission to use the compass. */
	export async function enable(): Promise<void> {
		if (!supported || listening) return;
		const orientation = window.DeviceOrientationEvent as OrientationEventClass;
		try {
			if (orientation.requestPermission && (await orientation.requestPermission()) !== 'granted') {
				onDenied();
				return;
			}
			listen();
		} catch {
			// Not called from a tap: the compass keeps asking to be tapped.
		}
	}

	onMount(() => {
		supported =
			'DeviceOrientationEvent' in window &&
			(navigator.maxTouchPoints > 0 || window.matchMedia('(pointer: coarse)').matches);
		// Works without a tap where no permission is needed or it was already given.
		void enable();
		return () => {
			window.removeEventListener('deviceorientationabsolute', handleOrientation);
			window.removeEventListener('deviceorientation', handleOrientation);
		};
	});
</script>

{#if supported}
	<button
		type="button"
		class="compass"
		onclick={() => void enable()}
		aria-label={heading === null
			? 'Turn on the compass'
			: `Compass: ${heading} degrees ${DIRECTIONS[Math.round(heading / 45) % 8]}`}
	>
		<svg viewBox="0 0 100 100" aria-hidden="true">
			<circle cx="50" cy="50" r="49" fill="rgba(17, 24, 39, 0.88)" />
			<g
				class="dial"
				class:off={rotation === null}
				style:transform={`rotate(${-(rotation ?? 0)}deg)`}
			>
				{#each TICKS as deg (deg)}
					<line
						x1="50"
						y1="8"
						x2="50"
						y2={deg % 90 === 0 ? 16 : 13}
						stroke="white"
						stroke-width={deg % 90 === 0 ? 2.5 : 1.2}
						transform={`rotate(${deg} 50 50)`}
					/>
				{/each}
				<polygon points="50,5 44,16 56,16" fill="#ef4444" />
				{#each LABELS as label (label.text)}
					<text
						x="50"
						y="29"
						text-anchor="middle"
						font-size="14"
						font-weight="700"
						fill={label.text === 'N' ? '#f87171' : 'white'}
						transform={`rotate(${label.deg} 50 50)`}>{label.text}</text
					>
				{/each}
			</g>
			{#if rotation !== null && controlHeading !== null}
				<!-- Next control: just outside the compass, turning with the dial. -->
				<g class="dial" style:transform={`rotate(${-rotation}deg)`}>
					<circle
						class="control-dot"
						cx="50"
						cy="-9"
						r="7"
						fill="#2563eb"
						stroke="white"
						stroke-width="2"
						transform={`rotate(${controlHeading} 50 50)`}
					/>
				</g>
			{/if}
			<!-- Fixed line: the direction the phone points. -->
			<line x1="50" y1="0" x2="50" y2="10" stroke="white" stroke-width="4" />
			{#if heading === null}
				<text x="50" y="56" text-anchor="middle" font-size="17" font-weight="700" fill="white">
					Tap
				</text>
			{:else}
				<text x="51" y="52" text-anchor="middle" font-size="18" font-weight="700" fill="white">
					{heading}°
				</text>
				<text x="50" y="65" text-anchor="middle" font-size="12" font-weight="600" fill="#d1d5db">
					{DIRECTIONS[Math.round(heading / 45) % 8]}
				</text>
			{/if}
		</svg>
	</button>
{/if}

<style>
	/* In the free space above the map buttons in the top right corner. */
	.compass {
		position: absolute;
		top: calc(env(safe-area-inset-top, 0px) + 16px);
		right: 16px;
		z-index: 1000;
		width: 72px;
		height: 72px;
		border-radius: 9999px;
		filter: drop-shadow(0 1px 3px rgba(0, 0, 0, 0.5));
	}

	/* The control dot sits outside the round dial. */
	.compass svg {
		overflow: visible;
	}

	.dial {
		transform-origin: 50px 50px;
		transition: transform 150ms ease-out;
	}

	.dial.off {
		opacity: 0.4;
	}
</style>
