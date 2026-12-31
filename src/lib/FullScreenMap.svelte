<script lang="ts">
	import { onMount, tick } from 'svelte';
	import { SvelteMap, SvelteSet } from 'svelte/reactivity';
	import type {
		Circle,
		CircleMarker,
		ImageOverlay,
		Layer,
		LeafletEvent,
		Map as LeafletMap,
		Marker,
		Polyline
	} from 'leaflet';
	import locationSvg from '$lib/assets/location-crosshairs-solid-full.svg?raw';
	import Compass from '$lib/Compass.svelte';
	import CoursePlannerModal from '$lib/CoursePlannerModal.svelte';
	import { generateCourse, type OrienteeringCourse } from '$lib/courseGenerator';
	import {
		createCourseImage,
		TRACK_OUTLINE_COLOR,
		type Bounds,
		type CourseImageOmap
	} from '$lib/courseImage';
	import RunResult from '$lib/RunResult.svelte';
	import { createRunSounds, type RunSounds } from '$lib/runSounds';
	import {
		OMAPS_MAX_DETAIL_TILES,
		createOmapsProjection,
		omapsTileClipPath,
		omapsTileKey,
		omapsTileRect,
		omapsTileUrl,
		omapsTileZoom,
		omapsTilesInArea,
		type OmapsProjection,
		type OmapsTile
	} from '$lib/omapsTiles';
	import {
		ALVSJO_BOUNDS,
		ALVSJO_MAX_ZOOM,
		ALVSJO_MIN_ZOOM,
		ALVSJO_OUTLINE,
		ALVSJO_TILE_URL,
		alvsjoTileUrlsInArea
	} from '$lib/alvsjoMap';
	import { createSpeedMeter, formatPace } from '$lib/runSpeed';
	import { createRunTrack, SPEED_COLORS } from '$lib/runTrack';
	import geomagnetism from 'geomagnetism';
	import { faCircleNodes } from '@fortawesome/free-solid-svg-icons';

	type TrailPoint = {
		lat: number;
		lng: number;
		timestamp: number;
	};

	type PendingControlEdit = {
		controlIndex: number;
		draftLat: number;
		draftLng: number;
	};

	type OMapsPolygon = {
		id: number;
		hasImage: boolean;
		area: number;
		largeThumbnailUrl: string;
		south: number;
		north: number;
		west: number;
		east: number;
	};

	type OMapsMapDetail = {
		id: number;
		url: string;
		width: number;
		height: number;
		topClipping: number;
		bottomClipping: number;
		leftClipping: number;
		rightClipping: number;
		center?: { latitude: number; longitude: number };
		projection?: { epsgCode: number; matrix: number[][] };
		defaultProjection?: {
			origin: { latitude: number; longitude: number };
			matrix: number[][];
		};
	};

	let mapContainer: HTMLDivElement | undefined;
	let error: string | null = $state(null);
	let plannerModal: CoursePlannerModal | undefined;
	let activeCourse: OrienteeringCourse | null = $state(null);
	let foundControls: SvelteSet<number> = new SvelteSet<number>();
	let userPosition: { lat: number; lng: number } | null = $state(null);
	let isRecordingTrail = $state(false);
	let recordedTrail: TrailPoint[] = $state([]);
	let trailPolyline: Polyline | null = null;
	let gpxDownloadUrl: string | null = $state(null);
	let gpxDownloadName: string = $state('trail.gpx');
	let pendingControlEdit: PendingControlEdit | null = $state(null);
	let acceptControlEdit = $state<() => void>(() => {});
	let rejectControlEdit = $state<() => void>(() => {});

	// Run mode: follow the course leg by leg with automatic punching.
	const RUN_CONTROL_RADIUS_M = 25;
	const RUN_DWELL_MS = 3000;
	let runActive = $state(false);
	let runFinished = $state(false);
	let runNextIndex = $state(1);
	let runStartedAt = 0;
	let runFinishedAt = $state(0);
	let runSummary = $state('');
	let runPanel: HTMLDivElement | undefined = $state();
	let createRunImage = $state<(signal: AbortSignal) => Promise<Blob>>(() =>
		Promise.reject(new Error('Map is not ready yet.'))
	);
	let runDistanceM: number | null = $state(null);
	// Direction to the next control in degrees from magnetic north, like the compass.
	let runControlHeading: number | null = $state(null);
	let runDeclination: number | null = null;
	let runAccuracyM: number | null = $state(null);
	let runDwellMs = $state(0);
	const runSpeedMeter = createSpeedMeter();
	const runTrack = createRunTrack();
	let runSpeedMps: number | null = $state(null);
	let compass: Compass | undefined;
	const COMPASS_DENIED_MESSAGE =
		'The compass is blocked. Close Safari, open the page again and allow motion access.';

	function handleCompassDenied() {
		error = COMPASS_DENIED_MESSAGE;
		setTimeout(() => {
			if (error === COMPASS_DENIED_MESSAGE) error = null;
		}, 6000);
	}
	let startRun = $state<() => void>(() => {});
	let stopRun = $state<() => void>(() => {});
	let punchCurrentControl = $state<() => void>(() => {});
	// While running the position is hidden; this button shows it for a while.
	const RUN_SHOW_POSITION_MS = 5000;
	let runPositionVisible = $state(false);
	let showRunPosition = $state<() => void>(() => {});
	// After a punch the map turns to the next leg slowly instead of jumping.
	const RUN_LEG_TRANSITION_MS = 5000;

	// Map scale. 1:4000 is the default; the label shows the current scale.
	// Scale is nominal: one CSS pixel is taken as 1/96 inch (0.2646 mm).
	const DEFAULT_MAP_SCALE = 4000;
	const METERS_PER_CSS_PX_AT_1_TO_1 = 0.0254 / 96;
	const EARTH_CIRCUMFERENCE_M = 40075016.686;
	let mapScale: number | null = $state(null);

	function metersPerPixel(zoom: number, lat: number) {
		return (EARTH_CIRCUMFERENCE_M * Math.cos((lat * Math.PI) / 180)) / (256 * 2 ** zoom);
	}

	function zoomForScale(scale: number, lat: number) {
		const mpp = scale * METERS_PER_CSS_PX_AT_1_TO_1;
		return Math.log2((EARTH_CIRCUMFERENCE_M * Math.cos((lat * Math.PI) / 180)) / (256 * mpp));
	}

	function formatScale(scale: number) {
		// Two significant figures: 1:4 000, 1:5 600, 1:12 000.
		const magnitude = 10 ** Math.max(0, Math.floor(Math.log10(scale)) - 1);
		return `1:${(Math.round(scale / magnitude) * magnitude).toLocaleString('sv-SE')}`;
	}

	function formatDuration(ms: number) {
		const seconds = Math.round(ms / 1000);
		const pad = (value: number) => String(value).padStart(2, '0');
		const hours = Math.floor(seconds / 3600);
		const minutes = Math.floor(seconds / 60) % 60;
		return `${hours > 0 ? `${hours}:${pad(minutes)}` : minutes}:${pad(seconds % 60)}`;
	}

	// Manual punch: the button must be held for the same 3 s as the GPS dwell,
	// so a stray tap in a pocket or on the run can't punch by mistake.
	const MANUAL_PUNCH_HOLD_MS = 3000;
	let manualHoldMs = $state(0);
	let manualHoldStart: number | null = null;
	let manualHoldFrame: number | null = null;

	function cancelManualHold() {
		manualHoldStart = null;
		manualHoldMs = 0;
		if (manualHoldFrame !== null) {
			cancelAnimationFrame(manualHoldFrame);
			manualHoldFrame = null;
		}
	}

	function startManualHold(event: PointerEvent) {
		event.preventDefault();
		cancelManualHold();
		manualHoldStart = performance.now();
		const tick = () => {
			if (manualHoldStart === null) return;
			manualHoldMs = performance.now() - manualHoldStart;
			if (manualHoldMs >= MANUAL_PUNCH_HOLD_MS) {
				cancelManualHold();
				punchCurrentControl();
				return;
			}
			manualHoldFrame = requestAnimationFrame(tick);
		};
		manualHoldFrame = requestAnimationFrame(tick);
	}


	const MAP_CONFIGS = {
		osm: {
			url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
			attribution: '&copy; OpenStreetMap contributors',
			name: 'OpenStreetMap'
		},
		cyclosm: {
			url: 'https://a.tile-cyclosm.openstreetmap.fr/cyclosm/{z}/{x}/{y}.png',
			attribution: '&copy; OpenStreetMap contributors | &copy; CyclOSM',
			name: 'CyclOSM'
		},
		openTopo: {
			url: 'https://tile.opentopomap.org/{z}/{x}/{y}.png',
			attribution:
				'&copy; OpenStreetMap contributors, SRTM | Map style: &copy; opentopomap.org (CC-BY-SA)',
			name: 'OpenTopoMap',
			// There are no sharper tiles, so closer views enlarge these.
			maxNativeZoom: 17
		},
		stockholmGra: {
			url: 'https://kartor.stockholm.se/bios/wms/app/baggis/web/WMS_STHLM_STOCKHOLMSKARTA_GRA',
			attribution: 'Kartbakgrund: Stockholms stad (WMS)',
			name: 'Stockholm Karta'
		}
	};

	const LOCATION_MAX_AGE_MS = 5000;
	const LOCATION_TIMEOUT_MS = 10000;
	const TRAIL_LOG_INTERVAL_MS = 3000; // Log position every 3 seconds
	const OMAPS_REFRESH_INTERVAL_MS = 200;
	// High-res Omaps overlays kick in at zoom 16 (Web Mercator), so the default
	// 1:4000 view (about zoom 16.2 in Stockholm) shows the sharp map.
	const OMAPS_HIGHRES_MIN_ZOOM = 16;
	const OMAPS_MAX_VISIBLE_OVERLAYS = 12;
	const OMAPS_LOWRES_OPACITY = 0.5;
	const OMAPS_HIGHRES_OPACITY = 1;
	const OMAPS_RETRY_MS = 15000;
	// More pixels per CSS pixel than this can't be seen on a map, but cost memory.
	const OMAPS_MAX_PIXEL_RATIO = 2;
	const OMAPS_VIEW_MARGIN_PX = 60;
	const OMAPS_WHOLE_MAP_TILE: OmapsTile = { z: 0, x: 0, y: 0 };
	// Tiles downloaded ahead for a run, since there may be no signal in the forest.
	const OMAPS_MAX_PRELOAD_TILES = 100;
	const OMAPS_PRELOAD_STEP_M = 150;
	const DOUBLE_TAP_MS = 400;

	let map!: LeafletMap;
	let isMapReady = false;
	let drawCourse: (course: OrienteeringCourse) => void = () => {};
	let stopRunTicker: () => void = () => {};
	let drawnCourseLayers: Layer[] = [];
	let lastTrailLogTime = 0;
	// Cached Leaflet module — populated inside initializeMap. Avoids repeated
	// dynamic imports (which create new Promise chains every call) and removes
	// the race window where multiple in-flight imports could each add a trail
	// polyline to the map while only the latest is tracked.
	let leafletLib: typeof import('leaflet') | null = null;
	let runSounds: RunSounds | null = null;
	const planIconPath = String(faCircleNodes.icon[4]);
	const planIconWidth = Number(faCircleNodes.icon[0]);
	const planIconHeight = Number(faCircleNodes.icon[1]);

	type SerializedCourse = {
		v: 1;
		startPoint: OrienteeringCourse['startPoint'];
		controls: OrienteeringCourse['controls'];
		goalPoint: OrienteeringCourse['goalPoint'];
		totalDistance: number;
		route: [number, number][];
	};

	function serializeCourse(course: OrienteeringCourse): string {
		const fmt = (value: number) => Number(value.toFixed(6));
		const start = `${fmt(course.startPoint.lat)},${fmt(course.startPoint.lng)}`;
		const controls = course.controls
			.map(
				(control) =>
					`${control.index},${encodeURIComponent(control.name)},${fmt(control.lat)},${fmt(control.lng)}`
			)
			.join('~');
		const goal = `${course.goalPoint.index},${fmt(course.goalPoint.lat)},${fmt(course.goalPoint.lng)}`;
		const route = course.route.map(([lat, lng]) => `${fmt(lat)},${fmt(lng)}`).join('~');

		return `v=1|s=${start}|c=${controls}|g=${goal}|d=${Math.round(course.totalDistance)}|r=${route}`;
	}

	function deserializeCourse(serialized: string): OrienteeringCourse | null {
		if (serialized.startsWith('v=1|')) {
			try {
				const sections = serialized.split('|').reduce(
					(acc, part) => {
						const [key, ...rest] = part.split('=');
						if (key) {
							acc[key] = rest.join('=');
						}
						return acc;
					},
					{} as Record<string, string>
				);

				const [startLat, startLng] = (sections.s ?? '').split(',').map(Number);
				const controls = (sections.c ?? '')
					.split('~')
					.filter(Boolean)
					.map((entry) => {
						const [indexRaw, nameRaw, latRaw, lngRaw] = entry.split(',');
						return {
							index: Number(indexRaw),
							name: decodeURIComponent(nameRaw ?? ''),
							lat: Number(latRaw),
							lng: Number(lngRaw)
						};
					});
				const [goalIndex, goalLat, goalLng] = (sections.g ?? '').split(',').map(Number);
				const totalDistance = Number(sections.d ?? '0');
				const route = (sections.r ?? '')
					.split('~')
					.filter(Boolean)
					.map((entry) => {
						const [latRaw, lngRaw] = entry.split(',');
						return [Number(latRaw), Number(lngRaw)] as [number, number];
					});

				if (
					!Number.isFinite(startLat) ||
					!Number.isFinite(startLng) ||
					controls.some(
						(control) =>
							!Number.isFinite(control.index)
							|| !Number.isFinite(control.lat)
							|| !Number.isFinite(control.lng)
					) ||
					!Number.isFinite(goalIndex) ||
					!Number.isFinite(goalLat) ||
					!Number.isFinite(goalLng) ||
					!Number.isFinite(totalDistance) ||
					route.length === 0
				) {
					return null;
				}

				return {
					startPoint: { index: 0, name: 'Start', lat: startLat, lng: startLng },
					controls,
					goalPoint: { index: goalIndex, name: 'Goal', lat: goalLat, lng: goalLng },
					totalDistance,
					route
				};
			} catch {
				return null;
			}
		}

		// Legacy format fallback (base64url JSON)
		try {
			const padded = serialized + '==='.slice((serialized.length + 3) % 4);
			const base64 = padded.replace(/-/g, '+').replace(/_/g, '/');
			const parsed = JSON.parse(atob(base64)) as Partial<SerializedCourse>;

			if (
				parsed.v !== 1 ||
				!parsed.startPoint ||
				!Array.isArray(parsed.controls) ||
				!parsed.goalPoint ||
				typeof parsed.totalDistance !== 'number' ||
				!Array.isArray(parsed.route)
			) {
				return null;
			}

			return {
				startPoint: parsed.startPoint,
				controls: parsed.controls,
				goalPoint: parsed.goalPoint,
				totalDistance: parsed.totalDistance,
				route: parsed.route as [number, number][]
			};
		} catch {
			return null;
		}
	}

	function updateCourseInUrl(course: OrienteeringCourse): void {
		const url = new URL(window.location.href);
		url.searchParams.set('course', serializeCourse(course));
		window.history.replaceState({}, '', url);
	}

	function loadCourseFromUrl(): OrienteeringCourse | null {
		const url = new URL(window.location.href);
		const serialized = url.searchParams.get('course');
		if (!serialized) return null;
		return deserializeCourse(serialized);
	}

	function getCurrentPositionOnce(): Promise<{ lat: number; lng: number }> {
		return new Promise((resolve, reject) => {
			if (!('geolocation' in navigator)) {
				reject(new Error('Geolocation is not supported'));
				return;
			}
			navigator.geolocation.getCurrentPosition(
				(position) =>
					resolve({ lat: position.coords.latitude, lng: position.coords.longitude }),
				reject,
				{ enableHighAccuracy: true, maximumAge: LOCATION_MAX_AGE_MS, timeout: LOCATION_TIMEOUT_MS }
			);
		});
	}

	async function handlePlanCourse(
		event: CustomEvent<{ kilometers: number; controls: number; start?: boolean }>
	) {
		const { kilometers, controls, start } = event.detail;
		if (start) {
			// Still inside the click that opened the run: unlock audio now.
			runSounds?.prime();
			void compass?.enable();
		}

		if (!isMapReady) {
			error = 'Map is not ready yet.';
			return;
		}

		rejectControlEdit();

		let position = userPosition;
		if (!position) {
			error = 'Finding your position…';
			try {
				position = await getCurrentPositionOnce();
				userPosition = position;
			} catch {
				error = 'Could not get your position. Enable location access and try again.';
				return;
			}
		}

		try {
			if (runActive) stopRun();
			error = 'Finding streets, paths and forest nearby…';
			const course = await generateCourse(position.lat, position.lng, kilometers, controls);
			activeCourse = course;
			foundControls = new SvelteSet<number>();
			drawCourse(activeCourse);
			updateCourseInUrl(activeCourse);
			error = null;
			if (start) startRun();
		} catch (err) {
			error = err instanceof Error ? err.message : 'Failed to generate course';
		}
	}

	function generateGPX(trail: TrailPoint[]): string {
		if (trail.length === 0) return '';

		const bounds = trail.reduce(
			(acc, point) => ({
				minLat: Math.min(acc.minLat, point.lat),
				maxLat: Math.max(acc.maxLat, point.lat),
				minLon: Math.min(acc.minLon, point.lng),
				maxLon: Math.max(acc.maxLon, point.lng)
			}),
			{ minLat: trail[0].lat, maxLat: trail[0].lat, minLon: trail[0].lng, maxLon: trail[0].lng }
		);

		const trkpts = trail
			.map(
				(point) =>
					`    <trkpt lat="${point.lat.toFixed(6)}" lon="${point.lng.toFixed(6)}">
      <time>${new Date(point.timestamp).toISOString()}</time>
    </trkpt>`
			)
			.join('\n');

		return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Orienteering Rundom"
     xmlns="http://www.topografix.com/GPX/1/1"
     xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
     xsi:schemaLocation="http://www.topografix.com/GPX/1/1
                         http://www.topografix.com/GPX/1/1/gpx.xsd">
  <metadata>
    <name>Trail Recording</name>
    <time>${new Date().toISOString()}</time>
    <bounds minlat="${bounds.minLat.toFixed(6)}" minlon="${bounds.minLon.toFixed(6)}" maxlat="${bounds.maxLat.toFixed(6)}" maxlon="${bounds.maxLon.toFixed(6)}" />
  </metadata>
  <trk>
    <name>Recorded Trail</name>
    <trkseg>
${trkpts}
    </trkseg>
  </trk>
</gpx>`;
	}

	function clearTrailPolyline(): void {
		if (trailPolyline && isMapReady) {
			map.removeLayer(trailPolyline);
		}
		trailPolyline = null;
	}

	function updateTrailVisualization(trail: TrailPoint[]): void {
		if (!isMapReady || !leafletLib) return;

		if (trail.length === 0) {
			clearTrailPolyline();
			return;
		}

		if (!trailPolyline) {
			const latLngs = trail.map((point) => [point.lat, point.lng] as [number, number]);
			trailPolyline = leafletLib
				.polyline(latLngs, {
					color: '#2563eb',
					weight: 4,
					opacity: 0.7,
					className: 'trail-line'
				})
				.addTo(map);
			return;
		}

		// Append only the newest point instead of rebuilding the entire SVG path.
		// Over a long ride this is the difference between O(1) and O(n) work per
		// GPS update, and it avoids leaking the old polyline if the previous
		// removeLayer call races with marker rendering.
		const last = trail[trail.length - 1];
		trailPolyline.addLatLng([last.lat, last.lng]);
	}

	function setGpxDownloadFromTrail(trail: TrailPoint[]): void {
		if (gpxDownloadUrl) {
			URL.revokeObjectURL(gpxDownloadUrl);
			gpxDownloadUrl = null;
		}

		if (trail.length === 0) return;

		const gpxContent = generateGPX(trail);
		const blob = new Blob([gpxContent], { type: 'application/gpx+xml' });
		gpxDownloadUrl = URL.createObjectURL(blob);
		gpxDownloadName = `trail-${new Date().toISOString().slice(0, 10)}.gpx`;
	}

	function extractOmapsList(payload: unknown): unknown[] {
		if (Array.isArray(payload)) return payload;
		if (!payload || typeof payload !== 'object') return [];

		const source = payload as Record<string, unknown>;
		const keys = ['maps', 'items', 'data', 'result', 'value'];
		for (const key of keys) {
			if (Array.isArray(source[key])) {
				return source[key] as unknown[];
			}
		}

		return [];
	}

	function boundsOverlap(
		a: { south: number; north: number; west: number; east: number },
		b: { south: number; north: number; west: number; east: number }
	): boolean {
		return !(a.east < b.west || a.west > b.east || a.north < b.south || a.south > b.north);
	}

	function getOmapsAxisAlignedBounds(
		polygon: OMapsPolygon
	): [[number, number], [number, number]] {
		return [
			[polygon.south, polygon.west],
			[polygon.north, polygon.east]
		];
	}

	onMount(() => {
		runSounds = createRunSounds();
		let locationWatchId: number | null = null;
		let mountedMap: LeafletMap | null = null;
		let controlEditMarker: Marker | null = null;
		let omapsRefreshTimeout: ReturnType<typeof setTimeout> | null = null;
		// Screen Wake Lock state. The lock is automatically released when the tab
		// becomes hidden (per spec); `wakeLockEnabled` records the user's intent
		// so we can re-acquire on visibilitychange.
		let wakeLockSentinel: WakeLockSentinel | null = null;
		let wakeLockEnabled = false;
		let wakeLockVisibilityHandler: (() => void) | null = null;

		const initializeMap = async () => {
			if (!mapContainer) return;

			try {
			// Dynamically import Leaflet
			const leaflet = await import('leaflet');
			const L = leaflet.default;
			leafletLib = L as unknown as typeof import('leaflet');
			// Side-effect import: registers L.imageOverlay.rotated for georeferenced
			// rotated image overlays (used for high-res Omaps images).
			await import('leaflet-imageoverlay-rotated');
			// leaflet-rotate patches the global Leaflet instance to add map bearing
			// support, used by run mode to turn the current leg "up" on screen.
			(globalThis as typeof globalThis & { L?: typeof L }).L = L;
			await import('leaflet-rotate');

			const clearControlEditMarker = () => {
				if (controlEditMarker) {
					if (map.hasLayer(controlEditMarker)) {
						map.removeLayer(controlEditMarker);
					}
					controlEditMarker = null;
				}
			};

			rejectControlEdit = () => {
				clearControlEditMarker();
				pendingControlEdit = null;
				error = null;
				if (activeCourse) {
					drawCourse(activeCourse);
				}
			};

			acceptControlEdit = () => {
				const course = activeCourse;
				const edit = pendingControlEdit;
				if (!course || !edit) return;

				const control = course.controls.find((item) => item.index === edit.controlIndex);
				if (!control) {
					rejectControlEdit();
					return;
				}

				const oldLat = control.lat;
				const oldLng = control.lng;
				control.lat = edit.draftLat;
				control.lng = edit.draftLng;

				const routeIndexByControlIndex = control.index;
				if (routeIndexByControlIndex > 0 && routeIndexByControlIndex < course.route.length - 1) {
					course.route[routeIndexByControlIndex] = [edit.draftLat, edit.draftLng];
				} else {
					const fallbackRouteIndex = course.route.findIndex(
						([lat, lng], index) =>
							index > 0
							&& index < course.route.length - 1
							&& Math.abs(lat - oldLat) < 0.000001
							&& Math.abs(lng - oldLng) < 0.000001
					);
					if (fallbackRouteIndex !== -1) {
						course.route[fallbackRouteIndex] = [edit.draftLat, edit.draftLng];
					}
				}

				clearControlEditMarker();
				pendingControlEdit = null;
				drawCourse(course);
				updateCourseInUrl(course);
				error = null;
			};

			const beginControlEdit = (control: OrienteeringCourse['controls'][number]) => {
				if (!activeCourse) return;

				rejectControlEdit();

				const editIcon = L.divIcon({
					className: 'control-edit-drag-icon',
					html: '<div class="control-edit-drag-dot"></div>',
					iconSize: [30, 30],
					iconAnchor: [15, 15]
				});

				controlEditMarker = L.marker([control.lat, control.lng], {
					icon: editIcon,
					draggable: true,
					autoPan: true,
					keyboard: false
				}).addTo(map);

				const syncDraft = () => {
					if (!controlEditMarker) return;
					const draft = controlEditMarker.getLatLng();
					pendingControlEdit = {
						controlIndex: control.index,
						draftLat: draft.lat,
						draftLng: draft.lng
					};
				};

				syncDraft();
				controlEditMarker.on('drag dragend', syncDraft);
				error = 'Drag control and confirm with Accept or Reject.';
			};

			let isOmapsLayerActive = true;
			// Maps whose high-res image has finished downloading. Once loaded they
			// stay high-res and fully opaque at every zoom level.
			const omapsHighResLoaded = new SvelteSet<number>();
			let omapsPolygons: OMapsPolygon[] | null = null;
			let omapsPolygonsRequest: Promise<OMapsPolygon[]> | null = null;
			let omapsPolygonShapes: Map<number, Array<[number, number]>> | null = null;
			let omapsPolygonShapesRequest: Promise<Map<number, Array<[number, number]>>> | null = null;
			const omapsDetailsById = new SvelteMap<number, OMapsMapDetail | null>();
			const omapsDetailRequestsById = new SvelteMap<number, Promise<OMapsMapDetail | null>>();
			// Low-res thumbnails, shown until the whole-map tile has loaded.
			const omapsThumbnailsById = new SvelteMap<number, ImageOverlay>();
			type TiledOmap = {
				projection: OmapsProjection;
				tiles: Map<string, ImageOverlay>;
				failedAt: Map<string, number>;
			};
			const omapsTiledById = new SvelteMap<number, TiledOmap>();
			// Visible maps from the bottom to the top.
			let omapsStack: number[] = [];
			let omapsRefreshRun = 0;
			let omapsPreload: AbortController | null = null;

			// Initialize map centered on the requested location in Älvsjö
			map = L.map(mapContainer, {
				rotate: true,
				bearing: 0,
				touchRotate: false,
				rotateControl: false,
				zoomControl: true,
				minZoom: 4,
				maxZoom: 19,
				// Fractional zoom with animation, so pinch, wheel and the +/- buttons
				// zoom smoothly instead of jumping a whole level at a time.
				zoomSnap: 0,
				zoomDelta: 0.5,
				wheelPxPerZoomLevel: 120,
				zoomAnimation: true,
				markerZoomAnimation: true
			}).setView([59.2754, 17.9819], zoomForScale(DEFAULT_MAP_SCALE, 59.2754));
			isMapReady = true;

			const updateMapScale = () => {
				const center = map.getCenter();
				mapScale = metersPerPixel(map.getZoom(), center.lat) / METERS_PER_CSS_PX_AT_1_TO_1;
			};
			updateMapScale();
			map.on('zoom zoomend moveend', updateMapScale);

			map.whenReady(() => {
				map.invalidateSize();
			});

			// Create base layers
			const osmLayer = L.tileLayer(MAP_CONFIGS.osm.url, {
				attribution: MAP_CONFIGS.osm.attribution,
				maxZoom: 19
			});

			const cyclosmLayer = L.tileLayer(MAP_CONFIGS.cyclosm.url, {
				attribution: MAP_CONFIGS.cyclosm.attribution,
				maxZoom: 19
			});

			// OpenStreetMap tiles as the background for the Omaps composite layer.
			const omapsBackgroundLayer = L.tileLayer(MAP_CONFIGS.osm.url, {
				attribution: MAP_CONFIGS.osm.attribution,
				maxZoom: 19
			});
			const omapsOverlayGroup = L.layerGroup();
			const omapsCompositeLayer = L.layerGroup([omapsBackgroundLayer, omapsOverlayGroup]);

			// The same orienteering maps, over OpenTopoMap. Only one base layer is on
			// the map at a time, so both can share the overlay group.
			const openTopoBackgroundLayer = L.tileLayer(MAP_CONFIGS.openTopo.url, {
				attribution: MAP_CONFIGS.openTopo.attribution,
				maxNativeZoom: MAP_CONFIGS.openTopo.maxNativeZoom,
				maxZoom: 19
			});
			const openTopoCompositeLayer = L.layerGroup([openTopoBackgroundLayer, omapsOverlayGroup]);

			// The map of Älvsjö, with OpenStreetMap around it.
			const alvsjoBackgroundLayer = L.tileLayer(MAP_CONFIGS.osm.url, {
				attribution: MAP_CONFIGS.osm.attribution,
				maxZoom: 19
			});
			const alvsjoMapLayer = L.tileLayer(ALVSJO_TILE_URL, {
				bounds: [
					[ALVSJO_BOUNDS.south, ALVSJO_BOUNDS.west],
					[ALVSJO_BOUNDS.north, ALVSJO_BOUNDS.east]
				],
				minZoom: ALVSJO_MIN_ZOOM,
				maxNativeZoom: ALVSJO_MAX_ZOOM,
				maxZoom: 19,
				zIndex: 2
			});
			const alvsjoCompositeLayer = L.layerGroup([alvsjoBackgroundLayer, alvsjoMapLayer]);

			const stockholmLayer = L.tileLayer.wms(MAP_CONFIGS.stockholmGra.url, {
				format: 'image/png',
				transparent: false,
				version: '1.1.1',
				attribution: MAP_CONFIGS.stockholmGra.attribution,
				maxZoom: 19
			});

			// Omaps (orienteering maps over OpenStreetMap) is the default background.
			omapsCompositeLayer.addTo(map);
			map.invalidateSize();

			const removeOmapsImage = (overlay: ImageOverlay) => {
				const element = overlay.getElement();
				const image = element?.querySelector('img') ?? (element as HTMLImageElement | undefined);
				omapsOverlayGroup.removeLayer(overlay);
				if (!image) return;
				// Safari keeps the unpacked picture of a removed image for a long
				// time, unless the image is pointed at something else.
				image.onload = null;
				image.onerror = null;
				image.src = L.Util.emptyImageUrl;
			};

			const removeOmap = (id: number) => {
				const thumbnail = omapsThumbnailsById.get(id);
				if (thumbnail) removeOmapsImage(thumbnail);
				omapsThumbnailsById.delete(id);
				for (const tile of omapsTiledById.get(id)?.tiles.values() ?? []) removeOmapsImage(tile);
				omapsTiledById.delete(id);
			};

			const applyOmapsStack = () => {
				omapsStack.forEach((id, index) => {
					// Course lines share this pane, with z-index 200.
					const zIndex = index * 2 + 1;
					omapsThumbnailsById.get(id)?.setZIndex(zIndex);
					for (const [key, tile] of omapsTiledById.get(id)?.tiles ?? []) {
						tile.setZIndex(key === omapsTileKey(OMAPS_WHOLE_MAP_TILE) ? zIndex : zIndex + 1);
					}
				});
			};

			// Tap on a map to raise it above the ones that overlap it. Course
			// markers stay above all maps, so they still get the taps first.
			const raiseOmap = (id: number) => {
				omapsStack = [...omapsStack.filter((other) => other !== id), id];
				applyOmapsStack();
				scheduleOmapsOverlayRefresh();
			};

			const omapsImageOptions = {
				interactive: true,
				bubblingMouseEvents: false,
				className: 'omaps-image-overlay'
			};

			const addOmapsTile = (id: number, map: TiledOmap, tile: OmapsTile) => {
				const key = omapsTileKey(tile);
				if (map.tiles.has(key)) return;
				if (Date.now() - (map.failedAt.get(key) ?? -Infinity) < OMAPS_RETRY_MS) return;

				const { left, top, right, bottom } = omapsTileRect(map.projection, tile);
				const overlay = (
					L.imageOverlay as unknown as {
						rotated: (
							url: string,
							topLeft: [number, number],
							topRight: [number, number],
							bottomLeft: [number, number],
							options: L.ImageOverlayOptions
						) => ImageOverlay;
					}
				).rotated(
					omapsTileUrl(id, tile),
					map.projection.toLatLng(left, top),
					map.projection.toLatLng(right, top),
					map.projection.toLatLng(left, bottom),
					{ ...omapsImageOptions, opacity: OMAPS_HIGHRES_OPACITY }
				);
				overlay.on('click', () => raiseOmap(id));
				overlay.addTo(omapsOverlayGroup);
				map.tiles.set(key, overlay);

				const image = overlay.getElement()?.querySelector('img');
				if (!image) return;
				image.style.clipPath = omapsTileClipPath(
					map.projection,
					tile,
					omapsPolygonShapes?.get(id)
				);
				image.onerror = () => {
					map.failedAt.set(key, Date.now());
					map.tiles.delete(key);
					removeOmapsImage(overlay);
					setTimeout(scheduleOmapsOverlayRefresh, OMAPS_RETRY_MS);
				};
				if (tile.z === 0) {
					overlay.on('load', () => {
						omapsHighResLoaded.add(id);
						scheduleOmapsOverlayRefresh();
					});
				}
			};

			const clearOmapsOverlays = () => {
				omapsRefreshRun += 1;
				for (const id of omapsStack) removeOmap(id);
				omapsStack = [];
				omapsDetailsById.clear();
				omapsDetailRequestsById.clear();
				if (omapsRefreshTimeout) {
					clearTimeout(omapsRefreshTimeout);
					omapsRefreshTimeout = null;
				}
			};

			const loadOmapsMapDetail = async (mapId: number): Promise<OMapsMapDetail | null> => {
				if (omapsDetailsById.has(mapId)) {
					return omapsDetailsById.get(mapId) ?? null;
				}

				const pending = omapsDetailRequestsById.get(mapId);
				if (pending) {
					return pending;
				}

				const request = (async () => {
					try {
						const response = await fetch(`/api/omaps/map/${mapId}`);
						if (!response.ok) return null;

						const payload = (await response.json()) as Record<string, unknown>;
						const projectionSource = payload.projection;
						const defaultProjectionSource = payload.defaultProjection;
						const centerSource = payload.center;
						const detail: OMapsMapDetail = {
							id: Number(payload.id),
							url: String(payload.url ?? ''),
							width: Number(payload.width ?? 0),
							height: Number(payload.height ?? 0),
							topClipping: Number(payload.topClipping ?? 0),
							bottomClipping: Number(payload.bottomClipping ?? 0),
							leftClipping: Number(payload.leftClipping ?? 0),
							rightClipping: Number(payload.rightClipping ?? 0),
							center:
								centerSource && typeof centerSource === 'object'
									? {
										latitude: Number((centerSource as Record<string, unknown>).latitude),
										longitude: Number((centerSource as Record<string, unknown>).longitude)
									}
									: undefined,
							projection:
								projectionSource && typeof projectionSource === 'object'
									? {
										epsgCode: Number((projectionSource as Record<string, unknown>).epsgCode),
										matrix: Array.isArray((projectionSource as Record<string, unknown>).matrix)
											? ((projectionSource as Record<string, unknown>).matrix as number[][])
											: []
									}
									: undefined,
							defaultProjection:
								defaultProjectionSource && typeof defaultProjectionSource === 'object'
									? {
										origin: {
											latitude: Number(
												((defaultProjectionSource as Record<string, unknown>).origin as Record<string, unknown>)
													?.latitude
											),
											longitude: Number(
												((defaultProjectionSource as Record<string, unknown>).origin as Record<string, unknown>)
													?.longitude
											)
										},
										matrix: Array.isArray((defaultProjectionSource as Record<string, unknown>).matrix)
											? ((defaultProjectionSource as Record<string, unknown>).matrix as number[][])
											: []
									}
									: undefined
						};

						if (!Number.isFinite(detail.id) || detail.id !== mapId || detail.url.length === 0) {
							omapsDetailsById.set(mapId, null);
							return null;
						}

						omapsDetailsById.set(mapId, detail);
						return detail;
					} catch {
						omapsDetailsById.set(mapId, null);
						return null;
					}
				})().finally(() => {
					omapsDetailRequestsById.delete(mapId);
				});

				omapsDetailRequestsById.set(mapId, request);
				return request;
			};

			const loadOmapsPolygons = async (): Promise<OMapsPolygon[]> => {
				if (omapsPolygons) return omapsPolygons;
				if (omapsPolygonsRequest) return omapsPolygonsRequest;

				omapsPolygonsRequest = (async () => {
					const response = await fetch('/api/omaps/polygons');
					if (!response.ok) {
						throw new Error(`Omaps polygon request failed (${response.status})`);
					}

					const payload = (await response.json()) as unknown;
					const polygons = extractOmapsList(payload)
						.map((entry) => {
							if (!entry || typeof entry !== 'object') return null;
							const source = entry as Record<string, unknown>;
							const polygon: OMapsPolygon = {
								id: Number(source.id),
								hasImage: Boolean(source.hasImage),
								area: Number(source.area ?? 0),
								largeThumbnailUrl: String(source.largeThumbnailUrl ?? ''),
								south: Number(source.south),
								north: Number(source.north),
								west: Number(source.west),
								east: Number(source.east)
							};
							if (
								!Number.isFinite(polygon.id)
								|| !Number.isFinite(polygon.south)
								|| !Number.isFinite(polygon.north)
								|| !Number.isFinite(polygon.west)
								|| !Number.isFinite(polygon.east)
							) {
								return null;
							}
							return polygon;
						})
						.filter((polygon): polygon is OMapsPolygon => polygon !== null);

					omapsPolygons = polygons;
					return polygons;
				})().finally(() => {
					omapsPolygonsRequest = null;
				});

				return omapsPolygonsRequest;
			};

			/**
			 * Fetches the binary `LoadMapPolygons` payload from Omaps and decodes it
			 * into a map of `id → [[lat, lng], ...]`. This mirrors the orange polygon
			 * outlines visible on omaps.net (used here to crop the white border of
			 * each map overlay via CSS `clip-path`). Layout per upstream JS:
			 *   - 4 bytes (Int32 LE): total map count
			 *   - per map:
			 *       - 8 bytes (Int64 LE): map id
			 *       - 4 bytes (Int32 LE): vertex count
			 *       - per vertex: 4 bytes lat×1e6 (Int32 LE), 4 bytes lng×1e6 (Int32 LE)
			 */
			const loadOmapsPolygonShapes = async (): Promise<Map<number, Array<[number, number]>>> => {
				if (omapsPolygonShapes) return omapsPolygonShapes;
				if (omapsPolygonShapesRequest) return omapsPolygonShapesRequest;

				omapsPolygonShapesRequest = (async () => {
					const response = await fetch('/api/omaps/polygon-shapes');
					if (!response.ok) {
						throw new Error(`Omaps polygon-shapes request failed (${response.status})`);
					}
					const buffer = await response.arrayBuffer();
					const view = new DataView(buffer);
					const result = new Map<number, Array<[number, number]>>();
					let offset = 0;
					if (buffer.byteLength < 4) {
						omapsPolygonShapes = result;
						return result;
					}
					const total = view.getInt32(offset, true);
					offset += 4;
					for (let i = 0; i < total; i++) {
						if (offset + 12 > buffer.byteLength) break;
						const id = view.getUint32(offset, true);
						// Upper 32 bits of the Int64 id are unused in practice (all map ids
						// fit in 32 bits), so skip them.
						offset += 8;
						const vertexCount = view.getInt32(offset, true);
						offset += 4;
						if (vertexCount < 0 || offset + vertexCount * 8 > buffer.byteLength) break;
						const verts: Array<[number, number]> = new Array(vertexCount);
						for (let j = 0; j < vertexCount; j++) {
							const lat = view.getInt32(offset, true) / 1e6;
							offset += 4;
							const lng = view.getInt32(offset, true) / 1e6;
							offset += 4;
							verts[j] = [lat, lng];
						}
						result.set(id, verts);
					}
					omapsPolygonShapes = result;
					return result;
				})().finally(() => {
					omapsPolygonShapesRequest = null;
				});

				return omapsPolygonShapesRequest;
			};

			const refreshOmapsOverlays = async () => {
				if (!isOmapsLayerActive) return;

				const run = ++omapsRefreshRun;
				const isOutdated = () => run !== omapsRefreshRun || !isOmapsLayerActive;

				try {
					const polygons = await loadOmapsPolygons();
					if (isOutdated()) return;

					const zoom = map.getZoom();
					const bounds = map.getBounds();
					const viewport = {
						south: bounds.getSouth(),
						north: bounds.getNorth(),
						west: bounds.getWest(),
						east: bounds.getEast()
					};
					const visible = findOmaps(polygons, viewport);
					const tiledIds = visible
						.map((polygon) => polygon.id)
						.filter(
							(id) =>
								zoom >= OMAPS_HIGHRES_MIN_ZOOM || runFinished || omapsHighResLoaded.has(id)
						);
					if (tiledIds.length > 0) {
						await Promise.all([
							...tiledIds.map(loadOmapsMapDetail),
							loadOmapsPolygonShapes().catch(() => null)
						]);
						if (isOutdated()) return;
					}

					const visibleIds = visible.map((polygon) => polygon.id);
					for (const id of omapsStack) if (!visibleIds.includes(id)) removeOmap(id);
					omapsStack = [
						...omapsStack.filter((id) => visibleIds.includes(id)),
						...visibleIds.filter((id) => !omapsStack.includes(id))
					];

					for (const polygon of visible) {
						const { id } = polygon;
						let tiled = omapsTiledById.get(id);
						if (!tiled && tiledIds.includes(id)) {
							const detail = omapsDetailsById.get(id);
							const projection = detail ? createOmapsProjection(detail) : null;
							if (projection) {
								tiled = { projection, tiles: new SvelteMap(), failedAt: new SvelteMap() };
								omapsTiledById.set(id, tiled);
							}
						}
						if (tiled) addOmapsTile(id, tiled, OMAPS_WHOLE_MAP_TILE);

						const thumbnail = omapsThumbnailsById.get(id);
						if (tiled && omapsHighResLoaded.has(id)) {
							if (thumbnail) removeOmapsImage(thumbnail);
							omapsThumbnailsById.delete(id);
						} else if (!thumbnail) {
							const overlay = L.imageOverlay(
								polygon.largeThumbnailUrl,
								L.latLngBounds(...getOmapsAxisAlignedBounds(polygon)),
								{ ...omapsImageOptions, opacity: OMAPS_LOWRES_OPACITY }
							);
							overlay.on('click', () => raiseOmap(id));
							overlay.addTo(omapsOverlayGroup);
							omapsThumbnailsById.set(id, overlay);
						}
					}

					refreshOmapsDetailTiles(zoom);
					applyOmapsStack();
				} catch {
					if (!error) {
						error = 'Could not load Omaps overlays.';
					}
				}
			};

			// Sharp tiles for the part of each map that is on screen. The maps on
			// top come first, because the number of tiles is limited to save memory.
			const refreshOmapsDetailTiles = (zoom: number) => {
				const size = map.getSize();
				const low = -OMAPS_VIEW_MARGIN_PX;
				const corners = [
					[low, low],
					[size.x - low, low],
					[size.x - low, size.y - low],
					[low, size.y - low]
				].map(([x, y]): [number, number] => {
					const { lat, lng } = map.containerPointToLatLng([x, y]);
					return [lat, lng];
				});
				const pixelsPerMeter = getOmapsPixelsPerMeter(zoom, map.getCenter().lat);

				let tilesLeft = OMAPS_MAX_DETAIL_TILES;
				for (const id of [...omapsStack].reverse()) {
					const tiled = omapsTiledById.get(id);
					if (!tiled) continue;
					// Wait for the whole-map tile, which makes the server fetch the map.
					const z = omapsHighResLoaded.has(id)
						? omapsTileZoom(tiled.projection, pixelsPerMeter)
						: 0;
					const wanted =
						z > 0 ? omapsTilesInArea(tiled.projection, z, corners).slice(0, tilesLeft) : [];
					tilesLeft -= wanted.length;

					const wantedKeys = [OMAPS_WHOLE_MAP_TILE, ...wanted].map(omapsTileKey);
					for (const [key, overlay] of tiled.tiles) {
						if (wantedKeys.includes(key)) continue;
						tiled.tiles.delete(key);
						removeOmapsImage(overlay);
					}
					for (const tile of wanted) addOmapsTile(id, tiled, tile);
				}
			};

			const getOmapsPixelsPerMeter = (zoom: number, lat: number) =>
				Math.min(window.devicePixelRatio || 1, OMAPS_MAX_PIXEL_RATIO) / metersPerPixel(zoom, lat);

			const findOmaps = (
				polygons: OMapsPolygon[],
				area: { south: number; north: number; west: number; east: number }
			) =>
				polygons
					.filter((polygon) => polygon.hasImage && boundsOverlap(area, polygon))
					.sort((a, b) => a.area - b.area)
					.slice(0, OMAPS_MAX_VISIBLE_OVERLAYS);

			// The maps for a picture of the area, the one on top first.
			const getOmapsForImage = async (area: Bounds): Promise<CourseImageOmap[]> => {
				const [polygons, outlines] = await Promise.all([
					loadOmapsPolygons(),
					loadOmapsPolygonShapes().catch(() => null)
				]);
				// Maps on screen keep their order there; the others go below them.
				const ids = findOmaps(polygons, area)
					.map(({ id }) => id)
					.sort((a, b) => omapsStack.indexOf(b) - omapsStack.indexOf(a));
				const details = await Promise.all(ids.map(loadOmapsMapDetail));
				return ids.flatMap((id, i) => {
					const detail = details[i];
					const projection = detail && createOmapsProjection(detail);
					return projection ? [{ id, projection, outline: outlines?.get(id) ?? null }] : [];
				});
			};

			// Download the maps along the course before they are needed. The tiles
			// go to the browser's cache and are not unpacked, so they take no memory.
			const preloadOmapsForCourse = async (course: OrienteeringCourse) => {
				omapsPreload?.abort();
				const isAlvsjoActive = map.hasLayer(alvsjoCompositeLayer);
				if (!isOmapsLayerActive && !isAlvsjoActive) return;
				const preload = new AbortController();
				omapsPreload = preload;

				const zoom = zoomForScale(DEFAULT_MAP_SCALE, course.startPoint.lat);
				const size = map.getSize();
				const radiusM =
					(Math.hypot(size.x, size.y) / 2) * metersPerPixel(zoom, course.startPoint.lat);
				const points = course.route.slice(1).flatMap(([lat, lng], i) => {
					const [fromLat, fromLng] = course.route[i];
					const length = L.latLng(fromLat, fromLng).distanceTo([lat, lng]);
					const steps = Math.max(1, Math.ceil(length / OMAPS_PRELOAD_STEP_M));
					return Array.from({ length: steps + 1 }, (_, step) => ({
						lat: fromLat + ((lat - fromLat) * step) / steps,
						lng: fromLng + ((lng - fromLng) * step) / steps
					}));
				});

				try {
					const polygons = isAlvsjoActive ? [] : await loadOmapsPolygons();
					const urls: string[] = [];
					for (const { lat, lng } of points) {
						const dLat = radiusM / 111320;
						const dLng = dLat / Math.cos((lat * Math.PI) / 180);
						const [south, north, west, east] = [lat - dLat, lat + dLat, lng - dLng, lng + dLng];
						const corners: [number, number][] = [
							[north, west],
							[north, east],
							[south, east],
							[south, west]
						];
						if (isAlvsjoActive) {
							for (const url of alvsjoTileUrlsInArea({ south, north, west, east })) {
								if (!urls.includes(url)) urls.push(url);
							}
						}
						for (const { id } of findOmaps(polygons, { south, north, west, east })) {
							const detail = await loadOmapsMapDetail(id);
							const projection = detail ? createOmapsProjection(detail) : null;
							if (!projection) continue;
							const z = omapsTileZoom(projection, getOmapsPixelsPerMeter(zoom, lat));
							const tiles = z > 0 ? omapsTilesInArea(projection, z, corners) : [];
							for (const tile of [OMAPS_WHOLE_MAP_TILE, ...tiles]) {
								const url = omapsTileUrl(id, tile);
								if (!urls.includes(url)) urls.push(url);
							}
						}
						if (preload.signal.aborted) return;
						if (urls.length >= OMAPS_MAX_PRELOAD_TILES) break;
					}

					const queue = urls.slice(0, OMAPS_MAX_PRELOAD_TILES);
					const worker = async () => {
						for (let url = queue.shift(); url; url = queue.shift()) {
							if (preload.signal.aborted) return;
							const response = await fetch(url, { signal: preload.signal }).catch(() => null);
							// Read to the end, or the browser won't cache it.
							await response?.arrayBuffer().catch(() => null);
						}
					};
					await Promise.all([worker(), worker()]);
				} catch {
					// Only a head start: the map loads what it needs anyway.
				}
			};

			// At most one refresh per interval. The map moves on every frame while
			// it turns to the next leg, so waiting for it to stop would take seconds.
			const scheduleOmapsOverlayRefresh = () => {
				if (!isOmapsLayerActive || omapsRefreshTimeout) return;
				omapsRefreshTimeout = setTimeout(() => {
					omapsRefreshTimeout = null;
					void refreshOmapsOverlays();
				}, OMAPS_REFRESH_INTERVAL_MS);
			};

			// Create layer control
			const baseLayers = {
				Omaps: omapsCompositeLayer,
				Älvsjö: alvsjoCompositeLayer,
				OpenTopoMap: openTopoCompositeLayer,
				Stockholm: stockholmLayer,
				OpenStreetMap: osmLayer,
				CyclOSM: cyclosmLayer
			};

			const layerControl = L.control.layers(baseLayers, {}, { position: 'topleft' });
			layerControl.addTo(map);

			// Location tracking state
			let userLocationMarker: CircleMarker | null = null;
			let userAccuracyCircle: Circle | null = null;
			let isLocationTrackingActive = false;
			let locationButton: HTMLButtonElement | null = null;
			mountedMap = map;

			const updateUserPosition = (position: GeolocationPosition) => {
				const { latitude, longitude, accuracy } = position.coords;
				const latLng = L.latLng(latitude, longitude);

				// Update Svelte store for reactivity
				userPosition = { lat: latitude, lng: longitude };

				if (!userLocationMarker) {
					userLocationMarker = L.circleMarker(latLng, {
						radius: 8,
						color: '#1d4ed8',
						fillColor: '#3b82f6',
						fillOpacity: 0.9,
						weight: 2
					}).addTo(map);
				} else {
					userLocationMarker.setLatLng(latLng);
				}

				if (!userAccuracyCircle) {
					userAccuracyCircle = L.circle(latLng, {
						radius: accuracy,
						color: '#60a5fa',
						fillColor: '#93c5fd',
						fillOpacity: 0.2,
						weight: 1
					}).addTo(map);
				} else {
					userAccuracyCircle.setLatLng(latLng);
					userAccuracyCircle.setRadius(accuracy);
				}

				if (isLocationTrackingActive) {
					const targetZoom = Math.min(map.getMaxZoom(), zoomForScale(DEFAULT_MAP_SCALE, latitude));
					map.flyTo(latLng, targetZoom, { duration: 1 });
				}
			};
// Keep blue dot in sync with map center when tracking is active
map.on('move', () => {
	if (isLocationTrackingActive && userLocationMarker) {
		const center = map.getCenter();
		userLocationMarker.setLatLng(center);
		// Optionally update accuracy circle too
		if (userAccuracyCircle) {
			userAccuracyCircle.setLatLng(center);
		}
		// Also update Svelte store
		userPosition = { lat: center.lat, lng: center.lng };
	}
});

			const startLocationWatch = () => {
				if (!isLocationTrackingActive && 'geolocation' in navigator) {
					isLocationTrackingActive = true;
					if (locationButton) {
						locationButton.classList.add('active');
					}

					locationWatchId = navigator.geolocation.watchPosition(
						updateUserPosition,
						(locationError) => {
							const message =
								locationError.code === locationError.PERMISSION_DENIED
									? 'Location permission denied. Enable location access to show your position.'
									: locationError.code === locationError.POSITION_UNAVAILABLE
										? 'Your position could not be found. Check location settings and try again.'
										: 'Could not fetch your position right now.';
							error = message;
						},
						{
							enableHighAccuracy: true,
							maximumAge: LOCATION_MAX_AGE_MS,
							timeout: LOCATION_TIMEOUT_MS
						}
						);
					}
				};

				const stopLocationWatch = () => {
					if (!isLocationTrackingActive) return;
					isLocationTrackingActive = false;
					if (locationButton) {
						locationButton.classList.remove('active');
						locationButton.title = 'Show and follow my position';
						locationButton.setAttribute('aria-pressed', 'false');
					}
					if (locationWatchId !== null) {
						navigator.geolocation.clearWatch(locationWatchId);
						locationWatchId = null;
					}
					if (userLocationMarker) {
						try {
							map.removeLayer(userLocationMarker);
						} catch {
							// Ignore if marker has already been removed
						}
						userLocationMarker = null;
					}
					if (userAccuracyCircle) {
						try {
							map.removeLayer(userAccuracyCircle);
						} catch {
							// Ignore if circle has already been removed
						}
						userAccuracyCircle = null;
					}
				};

			// Create location control with toggle behavior and crosshair icon
			const LocationControl = L.Control.extend({
				onAdd: () => {
					const container = L.DomUtil.create('div', 'leaflet-bar');
					locationButton = L.DomUtil.create('button', 'map-location-button', container) as HTMLButtonElement;
					locationButton.type = 'button';
					locationButton.title = 'Show and follow my position';
					locationButton.setAttribute('aria-label', 'Toggle follow my position');
					locationButton.setAttribute('aria-pressed', 'false');
locationButton.innerHTML = locationSvg.replace('<svg', '<svg width="18" height="18" fill="currentColor"');

					L.DomEvent.disableClickPropagation(container);
					const onLocationButtonClick = () => {
						if (!isLocationTrackingActive) {
							startLocationWatch();
							if (locationButton) {
								locationButton.title = 'Stop following my position';
								locationButton.setAttribute('aria-pressed', 'true');
							}
						} else {
							stopLocationWatch();
						}
					};
					L.DomEvent.on(locationButton, 'click', onLocationButtonClick);

					return container;
				}
			});

			const locationControl = new LocationControl({ position: 'topright' });
			locationControl.addTo(map);

			// Create planner control button
			const PlannerControl = L.Control.extend({
				onAdd: () => {
					const container = L.DomUtil.create('div', 'leaflet-bar');
					const planButton = L.DomUtil.create(
						'button',
						'map-planner-button',
						container
					) as HTMLButtonElement;
					planButton.type = 'button';
					planButton.title = 'Plan orienteering course';
					planButton.setAttribute('aria-label', 'Plan course');
					planButton.innerHTML =
						`<svg viewBox="0 0 ${planIconWidth} ${planIconHeight}" width="18" height="18" fill="currentColor" xmlns="http://www.w3.org/2000/svg"><path d="${planIconPath}"/></svg>`;

					L.DomEvent.disableClickPropagation(container);
					L.DomEvent.on(planButton, 'click', () => {
						plannerModal?.openModal();
					});

					return container;
				}
			});

			const plannerControl = new PlannerControl({ position: 'topright' });
			plannerControl.addTo(map);

				// Create trail recording control button
				const TrailControl = L.Control.extend({
					onAdd: () => {
						const container = L.DomUtil.create('div', 'leaflet-bar');
						const trailButton = L.DomUtil.create(
							'button',
							'map-trail-button',
							container
						) as HTMLButtonElement;
						trailButton.type = 'button';
						trailButton.title = 'Toggle trail recording';
						trailButton.setAttribute('aria-label', 'Toggle trail recording');
						trailButton.setAttribute('aria-pressed', 'false');
						trailButton.innerHTML =
							'<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor">'
							+ '<path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm0 18c-4.42 0-8-3.58-8-8s3.58-8 8-8 8 3.58 8 8-3.58 8-8 8zm0-14c-3.31 0-6 2.69-6 6s2.69 6 6 6 6-2.69 6-6-2.69-6-6-6z"/>'
							+ '</svg>';

						L.DomEvent.disableClickPropagation(container);
						L.DomEvent.on(trailButton, 'click', () => {
							isRecordingTrail = !isRecordingTrail;
							trailButton.setAttribute('aria-pressed', String(isRecordingTrail));
							if (isRecordingTrail) {
								if (gpxDownloadUrl) {
									URL.revokeObjectURL(gpxDownloadUrl);
									gpxDownloadUrl = null;
								}
								recordedTrail = [];
								lastTrailLogTime = 0;
								// Drop any leftover polyline from a previous recording so the
								// new session starts fresh and we don't keep two SVG paths alive.
								clearTrailPolyline();
								trailButton.classList.add('active');
							} else {
								trailButton.classList.remove('active');
								setGpxDownloadFromTrail(recordedTrail);
							}
						});

						return container;
					}
				});

				const trailControl = new TrailControl({ position: 'topright' });
				trailControl.addTo(map);

			// Screen Wake Lock control — only shown on touch-capable devices that
			// support the Wake Lock API (i.e. mobile browsers). Keeps the display
			// awake while orienteering so the user can glance at the map without
			// the screen dimming or locking.
			const supportsWakeLock = typeof navigator !== 'undefined' && 'wakeLock' in navigator;
			const isTouchDevice =
				typeof window !== 'undefined'
				&& (navigator.maxTouchPoints > 0
					|| window.matchMedia('(pointer: coarse)').matches);
			let wakeLockButtonEl: HTMLButtonElement | null = null;
			const acquireWakeLock = async () => {
				try {
					wakeLockSentinel = await navigator.wakeLock.request('screen');
					wakeLockSentinel.addEventListener('release', () => {
						wakeLockSentinel = null;
					});
				} catch {
					wakeLockSentinel = null;
				}
			};
			const setWakeLockEnabled = (enabled: boolean) => {
				if (!supportsWakeLock) return;
				wakeLockEnabled = enabled;
				if (wakeLockButtonEl) {
					wakeLockButtonEl.classList.toggle('active', enabled);
					wakeLockButtonEl.setAttribute('aria-pressed', String(enabled));
					wakeLockButtonEl.title = enabled ? 'Allow screen to sleep' : 'Keep screen on';
				}
				if (enabled) {
					if (!wakeLockSentinel) void acquireWakeLock();
				} else {
					const sentinel = wakeLockSentinel;
					wakeLockSentinel = null;
					if (sentinel) {
						void sentinel.release().catch(() => {});
					}
				}
			};

			if (supportsWakeLock) {
				// The browser drops the lock when the page is hidden; take it back
				// when the user returns.
				wakeLockVisibilityHandler = () => {
					if (wakeLockEnabled && !wakeLockSentinel && document.visibilityState === 'visible') {
						void acquireWakeLock();
					}
				};
				document.addEventListener('visibilitychange', wakeLockVisibilityHandler);
			}

			if (supportsWakeLock && isTouchDevice) {
				const WakeLockControl = L.Control.extend({
					onAdd: () => {
						const container = L.DomUtil.create('div', 'leaflet-bar');
						const wakeLockButton = L.DomUtil.create(
							'button',
							'map-wakelock-button',
							container
						) as HTMLButtonElement;
						wakeLockButton.type = 'button';
						wakeLockButton.title = 'Keep screen on';
						wakeLockButton.setAttribute('aria-label', 'Toggle keep screen on');
						wakeLockButton.setAttribute('aria-pressed', 'false');
						// Lightbulb-style icon to suggest "screen stays lit".
						wakeLockButton.innerHTML =
							'<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor">'
							+ '<path d="M12 2a7 7 0 0 0-4 12.74V17a2 2 0 0 0 2 2h4a2 2 0 0 0 2-2v-2.26A7 7 0 0 0 12 2zm-2 18v1a1 1 0 0 0 1 1h2a1 1 0 0 0 1-1v-1h-4z"/>'
							+ '</svg>';
						wakeLockButtonEl = wakeLockButton;

						L.DomEvent.disableClickPropagation(container);
						L.DomEvent.on(wakeLockButton, 'click', () => {
							setWakeLockEnabled(!wakeLockEnabled);
						});

						return container;
					}
				});

				const wakeLockControl = new WakeLockControl({ position: 'topright' });
				wakeLockControl.addTo(map);
			}

			// The background for a picture: the layer that is shown on the map.
			const getBackground = () =>
				map.hasLayer(stockholmLayer)
					? MAP_CONFIGS.stockholmGra
					: map.hasLayer(cyclosmLayer)
						? MAP_CONFIGS.cyclosm
						: map.hasLayer(openTopoCompositeLayer)
							? MAP_CONFIGS.openTopo
							: MAP_CONFIGS.osm;
			const getBackgroundAttribution = () =>
				getBackground().attribution.replaceAll('&copy;', '©');
			const getBackgroundTileUrl = (z: number, x: number, y: number) => {
				const { url } = getBackground();
				if (url !== MAP_CONFIGS.stockholmGra.url) {
					return L.Util.template(url, { z, x, y });
				}
				const side = EARTH_CIRCUMFERENCE_M / 2 ** z;
				const west = x * side - EARTH_CIRCUMFERENCE_M / 2;
				const north = EARTH_CIRCUMFERENCE_M / 2 - y * side;
				const query = new URLSearchParams({
					service: 'WMS',
					request: 'GetMap',
					version: '1.1.1',
					layers: '',
					styles: '',
					format: 'image/png',
					transparent: 'false',
					srs: 'EPSG:3857',
					width: '512',
					height: '512',
					bbox: [west, north - side, west + side, north].join(',')
				});
				return `${url}?${query}`;
			};

			map.on('baselayerchange', (event: LeafletEvent & { layer: Layer }) => {
				isOmapsLayerActive =
					event.layer === omapsCompositeLayer || event.layer === openTopoCompositeLayer;
				if (isOmapsLayerActive) {
					scheduleOmapsOverlayRefresh();
				} else {
					clearOmapsOverlays();
				}
			});

			let runTrackLayers: Polyline[] = [];

			// Draw course on map
			const drawCourseImpl = (course: OrienteeringCourse) => {
				// Remove previously drawn course layers only
				for (const layer of drawnCourseLayers) {
					if (map.hasLayer(layer)) {
						map.removeLayer(layer);
					}
				}
				drawnCourseLayers = [];

				// Draw route as clipped segments so lines touch marker borders, not centers.
				const getRoutePointRadiusPx = (index: number) => {
					if (index === 0) return 14; // Start triangle approximate half-size
					if (index === course.route.length - 1) return 20; // Goal outer circle radius
					return 12; // Control circle radius
				};

				for (let i = 0; i < course.route.length - 1; i += 1) {
					const from = L.latLng(course.route[i][0], course.route[i][1]);
					const to = L.latLng(course.route[i + 1][0], course.route[i + 1][1]);
					const fromPt = map.latLngToLayerPoint(from);
					const toPt = map.latLngToLayerPoint(to);
					const dx = toPt.x - fromPt.x;
					const dy = toPt.y - fromPt.y;
					const dist = Math.hypot(dx, dy);

					if (dist <= 0) continue;

					const fromRadius = getRoutePointRadiusPx(i);
					const toRadius = getRoutePointRadiusPx(i + 1);
					const ux = dx / dist;
					const uy = dy / dist;

					const clippedFrom = L.point(fromPt.x + ux * fromRadius, fromPt.y + uy * fromRadius);
					const clippedTo = L.point(toPt.x - ux * toRadius, toPt.y - uy * toRadius);

					const legActive = runActive && !runFinished && i === runNextIndex - 1;
					const legDone = runActive && !runFinished && i < runNextIndex - 1;
					const segment = L.polyline(
						[map.layerPointToLatLng(clippedFrom), map.layerPointToLatLng(clippedTo)],
						{
							color: legDone ? '#9ca3af' : '#ec4899',
							weight: legActive ? 4 : 3,
							opacity: runActive && !runFinished && !legActive ? 0.6 : 0.9,
							dashArray: '',
							className: 'course-route'
						}
					);

					segment.addTo(map);
					drawnCourseLayers.push(segment);
				}

				// Draw start point as an outlined equilateral triangle icon
				const startIcon = L.divIcon({
					className: 'course-start-icon',
					html: '<svg viewBox="0 0 100 87" width="32" height="29" aria-hidden="true"><polygon points="50,4 96,83 4,83" fill="none" stroke="#ec4899" stroke-width="10" stroke-linejoin="round"/></svg>',
					iconSize: [32, 29],
					iconAnchor: [16, 14]
				});
				const startMarker = L.marker([course.startPoint.lat, course.startPoint.lng], {
					icon: startIcon,
					interactive: false,
					keyboard: false
				});
				startMarker.bindPopup('Start');
				startMarker.addTo(map);
				drawnCourseLayers.push(startMarker);

				// Draw control points
				for (const control of course.controls) {
					const isFound = foundControls.has(control.index);
					const marker = L.circleMarker([control.lat, control.lng], {
						radius: 12,
						// All are found after the finish, so show the plain course then.
						color: isFound && !runFinished ? '#16a34a' : '#ec4899',
						fillColor: 'transparent',
						fillOpacity: 0,
						weight: 3,
						className: 'course-marker',
						interactive: true,
						bubblingMouseEvents: false
					});
					marker.bindPopup(`${control.name}${isFound ? ' ✓' : ''}`);
					marker.bindTooltip(String(control.index), {
						permanent: true,
						direction: 'right',
						offset: [18, 0],
						className: 'course-control-label',
						interactive: false
					});
					marker.addTo(map);
					// Manual double-tap detection. Leaflet's `dblclick` event does not
					// fire reliably from a touch on a marker (the first tap opens the
					// bound popup and absorbs the second tap before `dblclick` is
					// synthesised), so we track timing on `click` instead — works for
					// both mouse and touch.
					let lastTapAt = 0;
					marker.on('click', (event) => {
						const now = Date.now();
						if (now - lastTapAt < DOUBLE_TAP_MS) {
							lastTapAt = 0;
							L.DomEvent.stop(event);
							marker.closePopup();
							beginControlEdit(control);
						} else {
							lastTapAt = now;
						}
					});
					drawnCourseLayers.push(marker);
				}

				// Draw goal point as double circle
				const outerCircle = L.circleMarker([course.goalPoint.lat, course.goalPoint.lng], {
					radius: 20,
					color: '#ec4899',
					fillColor: 'transparent',
					fillOpacity: 0,
					weight: 3,
					className: 'course-marker',
					interactive: false,
					bubblingMouseEvents: false
				});
				outerCircle.bindPopup('Goal');
				outerCircle.addTo(map);
				drawnCourseLayers.push(outerCircle);

				const innerCircle = L.circleMarker([course.goalPoint.lat, course.goalPoint.lng], {
					radius: 10,
					color: '#ec4899',
					fillColor: 'transparent',
					fillOpacity: 0,
					weight: 3,
					className: 'course-marker',
					interactive: false,
					bubblingMouseEvents: false
				});
				innerCircle.bindPopup('Goal');
				innerCircle.addTo(map);
				drawnCourseLayers.push(innerCircle);

				// In run mode, show the punch radius around the next control.
				if (runActive && !runFinished) {
					const target = course.route[Math.min(runNextIndex, course.route.length - 1)];
					const punchZone = L.circle(target, {
						radius: RUN_CONTROL_RADIUS_M,
						color: '#ec4899',
						weight: 1,
						dashArray: '4 4',
						fillColor: '#ec4899',
						fillOpacity: 0.08,
						interactive: false
					});
					punchZone.addTo(map);
					drawnCourseLayers.push(punchZone);
				}

				// The finished run lies on top of the course.
				for (const layer of runTrackLayers) layer.bringToFront();
			};

			// Assign drawCourse to outer scope
			drawCourse = drawCourseImpl;

			// ---------- Run mode ----------
			let runUserMarker: CircleMarker | null = null;
			let runAccuracyCircle: Circle | null = null;
			let runArrowMarker: Marker | null = null;
			let runLastPosition: { lat: number; lng: number } | null = null;
			let runDwellStart: number | null = null;
			let lastAccuracyM: number | null = null;
			let runTicker: ReturnType<typeof setInterval> | null = null;
			let wakeLockWasEnabledBeforeRun = false;
			// Space kept free at the top (map controls) and bottom (run panel)
			// so the leg is drawn between them.
			const RUN_TOP_PAD_PX = 70;
			const RUN_BOTTOM_PAD_PX = 200;

			const getLegBearing = (from: { lat: number; lng: number }, to: { lat: number; lng: number }) => {
				const toRad = Math.PI / 180;
				const phi1 = from.lat * toRad;
				const phi2 = to.lat * toRad;
				const dLambda = (to.lng - from.lng) * toRad;
				const y = Math.sin(dLambda) * Math.cos(phi2);
				const x =
					Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLambda);
				return ((Math.atan2(y, x) / toRad) + 360) % 360;
			};

			// Turn the map so the leg points up, with the previous control near the
			// bottom and the next control near the top. The zoom is left as the
			// runner set it (1:4000 by default): if the whole leg fits it is
			// centred between the top controls and the run panel, otherwise the
			// previous control is kept at the bottom.
			let legAnimationFrame: number | null = null;
			const cancelLegAnimation = () => {
				if (legAnimationFrame !== null) {
					cancelAnimationFrame(legAnimationFrame);
					legAnimationFrame = null;
				}
			};
			map.on('dragstart', cancelLegAnimation);

			// Move `distanceM` metres from `origin` in compass direction `bearingDeg`.
			const offsetLatLng = (origin: { lat: number; lng: number }, bearingDeg: number, distanceM: number) => {
				const rad = (bearingDeg * Math.PI) / 180;
				const dLat = (distanceM * Math.cos(rad)) / 111320;
				const dLng =
					(distanceM * Math.sin(rad)) / (111320 * Math.cos((origin.lat * Math.PI) / 180));
				return L.latLng(origin.lat + dLat, origin.lng + dLng);
			};

			const getLegView = () => {
				const course = activeCourse;
				if (!course) return null;
				const toIdx = Math.min(runNextIndex, course.route.length - 1);
				const fromIdx = Math.max(0, toIdx - 1);
				const from = L.latLng(course.route[fromIdx][0], course.route[fromIdx][1]);
				const to = L.latLng(course.route[toIdx][0], course.route[toIdx][1]);
				const legBearing = getLegBearing(from, to);

				const size = map.getSize();
				const zoom = map.getZoom();
				const mpp = metersPerPixel(zoom, (from.lat + to.lat) / 2);
				const margin = 40;
				const usableTop = RUN_TOP_PAD_PX + margin;
				const usableBottom = size.y - RUN_BOTTOM_PAD_PX - margin;
				const usableHeight = Math.max(120, usableBottom - usableTop);
				const legMeters = from.distanceTo(to);
				let center;
				if (legMeters <= usableHeight * mpp) {
					// Whole leg fits: put its middle in the middle of the free area.
					const middle = L.latLng((from.lat + to.lat) / 2, (from.lng + to.lng) / 2);
					// The middle sits above the screen centre, so the centre is behind it.
					const shiftPx = size.y / 2 - (usableTop + usableBottom) / 2;
					center = offsetLatLng(middle, legBearing + 180, shiftPx * mpp);
				} else {
					// Leg is longer than the screen: keep the previous control at the bottom.
					const shiftPx = usableBottom - size.y / 2;
					center = offsetLatLng(from, legBearing, shiftPx * mpp);
				}
				return { bearing: -legBearing, center, zoom };
			};

			const showCurrentLeg = (durationMs = 0) => {
				const view = getLegView();
				if (!view) return;
				cancelLegAnimation();
				if (durationMs <= 0) {
					map.setBearing(view.bearing);
					map.setView(view.center, view.zoom, { animate: false });
					return;
				}
				const startBearing = map.getBearing();
				// Turn the short way round.
				const bearingDelta = ((((view.bearing - startBearing) % 360) + 540) % 360) - 180;
				const startCenter = map.getCenter();
				const startTime = performance.now();
				const ease = (t: number) => (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2);
				const step = () => {
					const t = Math.min(1, (performance.now() - startTime) / durationMs);
					const k = ease(t);
					// Re-aim each frame so a zoom during the turn still ends up right.
					const target = getLegView() ?? view;
					map.setBearing(startBearing + bearingDelta * k);
					map.setView(
						L.latLng(
							startCenter.lat + (target.center.lat - startCenter.lat) * k,
							startCenter.lng + (target.center.lng - startCenter.lng) * k
						),
						map.getZoom(),
						{ animate: false }
					);
					legAnimationFrame = t < 1 ? requestAnimationFrame(step) : null;
				};
				legAnimationFrame = requestAnimationFrame(step);
			};

			const updateRunTarget = () => {
				const course = activeCourse;
				if (!runActive || runFinished || !course || !runLastPosition) {
					runDistanceM = null;
					return;
				}
				const target = course.route[Math.min(runNextIndex, course.route.length - 1)];
				const distance = L.latLng(runLastPosition.lat, runLastPosition.lng).distanceTo(
					L.latLng(target[0], target[1])
				);
				runDistanceM = distance;
				// The map uses true north but the compass magnetic north. The difference
				// (about 8° in Stockholm) is the same for the whole run.
				runDeclination ??= geomagnetism
					.model()
					.point([runLastPosition.lat, runLastPosition.lng]).decl;
				runControlHeading =
					getLegBearing(runLastPosition, { lat: target[0], lng: target[1] }) - runDeclination;
				if (distance <= RUN_CONTROL_RADIUS_M) {
					if (runDwellStart === null) runDwellStart = Date.now();
				} else {
					runDwellStart = null;
					runDwellMs = 0;
				}
			};

			const punchControl = () => {
				const course = activeCourse;
				if (!runActive || runFinished || !course) return;
				const index = runNextIndex;
				const isFinish = index >= course.route.length - 1;
				foundControls.add(index);
				cancelManualHold();
				runDwellStart = null;
				runDwellMs = 0;
				runSounds?.play(isFinish ? 'finish' : 'punch');
				if (isFinish) {
					runFinished = true;
					runDistanceM = null;
					runFinishedAt = Date.now();
					const kilometers = (course.totalDistance / 1000).toFixed(1);
					runSummary = `${kilometers} km course · ${formatDuration(runFinishedAt - runStartedAt)}`;
				} else {
					runNextIndex = index + 1;
				}
				drawCourse(course);
				updateRunArrow();
				if (!isFinish) {
					showCurrentLeg(RUN_LEG_TRANSITION_MS);
					updateRunTarget();
				} else {
					void showFinishedRun();
				}
			};
			punchCurrentControl = punchControl;

			const getFinishedRunBounds = (course: OrienteeringCourse) =>
				L.latLngBounds([...course.route, ...runTrack.lines().flat(2)]);

			// The whole course with north up, and the way the runner took.
			const showFinishedRun = async () => {
				endRunPositionPeek();
				cancelLegAnimation();
				renderRunTrack();
				// The panel gets another height when the run is finished.
				await tick();
				if (!runFinished || !activeCourse) return;
				map.setBearing(0);
				map.fitBounds(getFinishedRunBounds(activeCourse), {
					// Room for the map buttons on the sides, the symbols and their numbers.
					paddingTopLeft: [64, RUN_TOP_PAD_PX + 30],
					paddingBottomRight: [96, (runPanel?.offsetHeight ?? RUN_BOTTOM_PAD_PX) + 40],
					maxZoom: zoomForScale(DEFAULT_MAP_SCALE, activeCourse.startPoint.lat),
					animate: false
				});
			};

			createRunImage = async (signal) => {
				const course = activeCourse;
				if (!course) throw new Error('There is no course.');
				const area = getFinishedRunBounds(course);
				const bounds = {
					south: area.getSouth(),
					north: area.getNorth(),
					west: area.getWest(),
					east: area.getEast()
				};
				const date = new Date(runFinishedAt).toLocaleDateString('sv-SE');
				const omaps = isOmapsLayerActive ? await getOmapsForImage(bounds) : [];
				signal.throwIfAborted();
				return createCourseImage({
					course,
					track: runTrack.lines(),
					bounds,
					omaps,
					backgrounds: [
						...(map.hasLayer(alvsjoCompositeLayer)
							? [
									{
										tileUrl: (z: number, x: number, y: number) =>
											L.Util.template(ALVSJO_TILE_URL, { z, x, y }),
										maxZoom: ALVSJO_MAX_ZOOM,
										outline: ALVSJO_OUTLINE
									}
								]
							: []),
						{
							tileUrl: getBackgroundTileUrl,
							maxZoom: map.hasLayer(openTopoCompositeLayer)
								? MAP_CONFIGS.openTopo.maxNativeZoom
								: undefined
						}
					],
					attribution: [
						...(omaps.length > 0 ? ['Orienteering maps: omaps.net'] : []),
						getBackgroundAttribution()
					].join(' | '),
					title: `${date} · ${runSummary}`,
					signal
				});
			};

			// Small arrow beside the position dot, pointing at the next control.
			// It is only on the map while the dot is.
			const updateRunArrow = () => {
				const course = activeCourse;
				if (!runUserMarker || !runActive || runFinished || !course) {
					if (runArrowMarker) map.removeLayer(runArrowMarker);
					runArrowMarker = null;
					return;
				}
				const from = runUserMarker.getLatLng();
				const target = course.route[Math.min(runNextIndex, course.route.length - 1)];
				if (!runArrowMarker) {
					runArrowMarker = L.marker(from, {
						icon: L.divIcon({
							className: 'run-arrow-icon',
							html: '<svg viewBox="0 0 80 80" width="80" height="80" aria-hidden="true"><path d="M40 6 L51 25 L40 20 L29 25 Z" fill="#1d4ed8" stroke="white" stroke-width="2" stroke-linejoin="round"/></svg>',
							iconSize: [80, 80],
							iconAnchor: [40, 40]
						}),
						interactive: false,
						keyboard: false,
						zIndexOffset: 1000
					}).addTo(map);
				} else {
					runArrowMarker.setLatLng(from);
				}
				const svg = runArrowMarker.getElement()?.querySelector('svg');
				if (svg) {
					// The map itself is turned, so add its bearing to the compass direction.
					const angle = getLegBearing(from, { lat: target[0], lng: target[1] }) + map.getBearing();
					svg.style.transform = `rotate(${angle}deg)`;
				}
			};
			map.on('rotate', updateRunArrow);

			// Thin line where the runner has been, coloured by speed. It is only on
			// the map while the position is shown, so a long run costs nothing to
			// draw the rest of the time.
			// After the finish it stays, thicker and with an outline.
			const renderRunTrack = () => {
				const lines = runTrack.lines();
				if (runTrackLayers.length === 0) {
					const addLine = (color: string, weight: number) =>
						L.polyline([], { color, weight, opacity: 1, interactive: false }).addTo(map);
					runTrackLayers = [
						addLine(TRACK_OUTLINE_COLOR, runFinished ? 6 : 0),
						...SPEED_COLORS.map(({ color }) => addLine(color, runFinished ? 4 : 2))
					];
				}
				const [outline, ...colored] = runTrackLayers;
				if (runFinished) outline.setLatLngs(lines.flat());
				colored.forEach((layer, index) => layer.setLatLngs(lines[index]));
			};

			const hideRunPosition = () => {
				for (const layer of runTrackLayers) map.removeLayer(layer);
				runTrackLayers = [];
				for (const layer of [runUserMarker, runAccuracyCircle]) {
					if (layer && map.hasLayer(layer)) map.removeLayer(layer);
				}
				runUserMarker = null;
				runAccuracyCircle = null;
				updateRunArrow();
			};

			const renderRunPosition = () => {
				if (!runLastPosition) return;
				renderRunTrack();
				const latLng = L.latLng(runLastPosition.lat, runLastPosition.lng);
				const accuracy = runAccuracyM ?? 0;
				if (!runAccuracyCircle) {
					runAccuracyCircle = L.circle(latLng, {
						radius: accuracy,
						color: '#60a5fa',
						fillColor: '#93c5fd',
						fillOpacity: 0.15,
						weight: 1,
						interactive: false
					}).addTo(map);
				} else {
					runAccuracyCircle.setLatLng(latLng);
					runAccuracyCircle.setRadius(accuracy);
				}
				if (!runUserMarker) {
					runUserMarker = L.circleMarker(latLng, {
						radius: 8,
						color: '#1d4ed8',
						fillColor: '#3b82f6',
						fillOpacity: 0.9,
						weight: 2,
						interactive: false
					}).addTo(map);
				} else {
					runUserMarker.setLatLng(latLng);
				}
				updateRunArrow();
			};

			// The position is hidden while running; the button shows it for 5 s.
			// If the runner is off screen the map pans there, and turns back to
			// the leg view when the time is up.
			let runPositionTimer: ReturnType<typeof setTimeout> | null = null;
			let runPositionPanned = false;
			const endRunPositionPeek = () => {
				if (runPositionTimer) clearTimeout(runPositionTimer);
				runPositionTimer = null;
				runPositionVisible = false;
				hideRunPosition();
				if (runPositionPanned && runActive && !runFinished) showCurrentLeg(1000);
				runPositionPanned = false;
			};
			showRunPosition = () => {
				if (!runActive) return;
				if (runPositionTimer) clearTimeout(runPositionTimer);
				runPositionVisible = true;
				renderRunPosition();
				if (runLastPosition) {
					const point = map.latLngToContainerPoint(
						L.latLng(runLastPosition.lat, runLastPosition.lng)
					);
					const size = map.getSize();
					const offScreen =
						point.x < 20 ||
						point.x > size.x - 20 ||
						point.y < RUN_TOP_PAD_PX ||
						point.y > size.y - RUN_BOTTOM_PAD_PX;
					if (offScreen) {
						cancelLegAnimation();
						map.panTo(L.latLng(runLastPosition.lat, runLastPosition.lng), { animate: true });
						runPositionPanned = true;
					}
				}
				runPositionTimer = setTimeout(endRunPositionPeek, RUN_SHOW_POSITION_MS);
			};

			const handleRunPosition = (lat: number, lng: number, accuracy: number) => {
				if (!runActive) return;
				runLastPosition = { lat, lng };
				runAccuracyM = accuracy;
				if (runPositionVisible) renderRunPosition();
				updateRunTarget();
			};

			startRun = () => {
				const course = activeCourse;
				if (!course) return;
				runSounds?.play('start');
				rejectControlEdit();
				// Follow mode keeps re-centring on the user, which would fight the
				// leg view, so turn it off while running.
				stopLocationWatch();
				runActive = true;
				runFinished = false;
				runStartedAt = Date.now();
				// The runner is standing at the start when pressing start.
				foundControls.clear();
				foundControls.add(0);
				runNextIndex = 1;
				runDwellStart = null;
				runDwellMs = 0;
				runAccuracyM = userPosition ? lastAccuracyM : null;
				runLastPosition = userPosition;
				if (runLastPosition && lastAccuracyM !== null) {
					handleRunPosition(runLastPosition.lat, runLastPosition.lng, lastAccuracyM);
				}
				wakeLockWasEnabledBeforeRun = wakeLockEnabled;
				setWakeLockEnabled(true);
				if (runTicker) clearInterval(runTicker);
				runSpeedMeter.reset();
				runDeclination = null;
				runTrack.reset();
				runSpeedMps = null;
				runTicker = setInterval(() => {
					runSpeedMps = runSpeedMeter.current();
					if (runDwellStart === null) return;
					runDwellMs = Date.now() - runDwellStart;
					if (runDwellMs >= RUN_DWELL_MS) {
						punchControl();
					}
				}, 200);
				drawCourse(course);
				const startPoint = course.route[0];
				map.setZoom(zoomForScale(DEFAULT_MAP_SCALE, startPoint[0]), { animate: false });
				showCurrentLeg();
				updateRunTarget();
				error = null;
				void preloadOmapsForCourse(course);
			};

			stopRun = () => {
				omapsPreload?.abort();
				cancelManualHold();
				runActive = false;
				runFinished = false;
				runDwellStart = null;
				runDwellMs = 0;
				runDistanceM = null;
				if (runTicker) {
					clearInterval(runTicker);
					runTicker = null;
				}
				cancelLegAnimation();
				endRunPositionPeek();
				map.setBearing(0);
				if (!wakeLockWasEnabledBeforeRun) setWakeLockEnabled(false);
				if (activeCourse) drawCourse(activeCourse);
			};
			stopRunTicker = () => {
				omapsPreload?.abort();
				if (runTicker) clearInterval(runTicker);
				runTicker = null;
				cancelLegAnimation();
				if (runPositionTimer) clearTimeout(runPositionTimer);
				runPositionTimer = null;
			};

			// Redraw the course only when the zoom level changes. Route segments are
			// clipped against marker borders using layer-point math, which is
			// invariant under pan — re-running drawCourse on every `moveend` rebuilt
			// every marker, popup and tooltip on each cycling-induced pan and was a
			// major source of long-session memory churn.
			map.on('zoomend', () => {
				if (activeCourse) {
					drawCourse(activeCourse);
				}
				if (isOmapsLayerActive) {
					scheduleOmapsOverlayRefresh();
				}
			});
			map.on('moveend', () => {
				if (isOmapsLayerActive) {
					scheduleOmapsOverlayRefresh();
				}
			});
			// Omaps is the default layer, so load its overlays for the initial view.
			scheduleOmapsOverlayRefresh();

			// Load and draw a shared course from URL if present
			const sharedCourse = loadCourseFromUrl();
			if (sharedCourse) {
				activeCourse = sharedCourse;
				foundControls = new SvelteSet<number>();
				drawCourse(sharedCourse);
			}

			// Trail logging from location updates
				if (locationWatchId !== null) {
					navigator.geolocation.clearWatch(locationWatchId);
				}

				locationWatchId = navigator.geolocation.watchPosition(
					(position) => {
						const { latitude, longitude } = position.coords;
						userPosition = { lat: latitude, lng: longitude };

						// Log position to trail if recording
						const now = Date.now();
						if (isRecordingTrail && now - lastTrailLogTime >= TRAIL_LOG_INTERVAL_MS) {
							recordedTrail.push({
								lat: latitude,
								lng: longitude,
								timestamp: now
							});
							lastTrailLogTime = now;
							updateTrailVisualization(recordedTrail);
						}

						// Run mode: auto-punch when inside the control circle long enough.
						lastAccuracyM = position.coords.accuracy;
						// A fix arrived, so drop any earlier "position not found" error.
						if (
							error === 'Your position could not be found. Check location settings and try again.'
							|| error === 'Could not fetch your position right now.'
						) {
							error = null;
						}
						if (runActive && !runFinished) {
							runSpeedMeter.add(position);
							runTrack.add(position, runSpeedMeter.current(position.timestamp));
						}
						handleRunPosition(latitude, longitude, position.coords.accuracy);
					},
					(locationError) => {
						const message =
							locationError.code === locationError.PERMISSION_DENIED
								? 'Location permission denied. Enable location access to show your position.'
								: locationError.code === locationError.POSITION_UNAVAILABLE
									? 'Your position could not be found. Check location settings and try again.'
									: 'Could not fetch your position right now.';
						error = message;
					},
					{
						enableHighAccuracy: true,
						maximumAge: LOCATION_MAX_AGE_MS,
						timeout: LOCATION_TIMEOUT_MS
					}
				);

			} catch (err) {
				error = err instanceof Error ? err.message : 'An unknown error occurred';
				console.error('Map initialization error:', err);
			}
		};

		void initializeMap();

		return () => {
			stopRunTicker();
			if (wakeLockVisibilityHandler) {
				document.removeEventListener('visibilitychange', wakeLockVisibilityHandler);
				wakeLockVisibilityHandler = null;
			}
			wakeLockEnabled = false;
			if (wakeLockSentinel) {
				void wakeLockSentinel.release().catch(() => {});
				wakeLockSentinel = null;
			}
			if (omapsRefreshTimeout) {
				clearTimeout(omapsRefreshTimeout);
			}
			if (gpxDownloadUrl) {
				URL.revokeObjectURL(gpxDownloadUrl);
			}
			if (controlEditMarker && mountedMap && mountedMap.hasLayer(controlEditMarker)) {
				mountedMap.removeLayer(controlEditMarker);
			}
			pendingControlEdit = null;
			acceptControlEdit = () => {};
			rejectControlEdit = () => {};
			if (locationWatchId !== null) {
				navigator.geolocation.clearWatch(locationWatchId);
			}
			runSounds?.dispose();
			runSounds = null;
			leafletLib = null;
			trailPolyline = null;
			if (mountedMap) {
				mountedMap.remove();
				isMapReady = false;
			}
		};
	});
</script>

<CoursePlannerModal bind:this={plannerModal} on:plan={handlePlanCourse} />

<div bind:this={mapContainer} class="h-screen w-screen"></div>
{#if pendingControlEdit}
	<div class="absolute bottom-16 left-1/2 z-[1001] flex -translate-x-1/2 gap-2 rounded-lg bg-white/95 p-2 shadow-lg backdrop-blur-sm">
		<button
			type="button"
			onclick={acceptControlEdit}
			class="rounded bg-green-600 px-3 py-1 text-sm font-semibold text-white hover:bg-green-700"
		>
			Accept
		</button>
		<button
			type="button"
			onclick={rejectControlEdit}
			class="rounded bg-gray-500 px-3 py-1 text-sm font-semibold text-white hover:bg-gray-600"
		>
			Reject
		</button>
	</div>
{/if}
<Compass
	bind:this={compass}
	onDenied={handleCompassDenied}
	controlHeading={runDistanceM === null ? null : runControlHeading}
/>
{#if !runActive && !pendingControlEdit && (activeCourse || (gpxDownloadUrl && !isRecordingTrail))}
	<div class="run-bottom absolute left-1/2 z-[1000] flex -translate-x-1/2 flex-col items-center gap-2">
		{#if activeCourse}
			<button
				type="button"
				onclick={() => {
					void compass?.enable();
					startRun();
				}}
				class="rounded-full bg-pink-600 px-8 py-3 text-lg font-bold text-white shadow-lg hover:bg-pink-700"
			>
				▶ Start run
			</button>
		{/if}
		{#if gpxDownloadUrl && !isRecordingTrail}
			<div class="rounded-lg bg-white/95 px-4 py-2 shadow-lg backdrop-blur-sm">
				<a
					href={gpxDownloadUrl}
					download={gpxDownloadName}
					class="text-sm font-semibold text-blue-700 underline decoration-2 underline-offset-2 hover:text-blue-800"
				>
					Download GPX trail
				</a>
			</div>
		{/if}
	</div>
{/if}
{#if mapScale !== null && !(runActive && activeCourse)}
	<span
		class="map-scale pointer-events-none absolute right-3 z-[1000] rounded bg-white/90 px-2 py-0.5 text-sm font-semibold tabular-nums text-gray-800 shadow"
	>
		{formatScale(mapScale)}
	</span>
{/if}
{#if runActive && activeCourse}
	{@const lastIndex = activeCourse.route.length - 1}
	{@const targetLabel =
		runNextIndex >= lastIndex ? 'Finish' : `Control ${runNextIndex} / ${lastIndex - 1}`}
	<div
		bind:this={runPanel}
		class="run-panel absolute inset-x-0 bottom-0 z-[1001] bg-white/95 px-4 pt-3 shadow-2xl backdrop-blur-sm"
	>
		{#if mapScale !== null}
			<span
				class="pointer-events-none absolute right-3 bottom-full mb-2 rounded bg-white/90 px-2 py-0.5 text-sm font-semibold tabular-nums text-gray-800 shadow"
			>
				{formatScale(mapScale)}
			</span>
		{/if}
		{#if runFinished}
			<RunResult summary={runSummary} createImage={createRunImage} onClose={() => stopRun()} />
		{:else}
			<div class="flex items-baseline justify-between gap-2">
				<span class="text-xl font-bold text-gray-900">
					<span class="hidden min-[440px]:inline">Next: </span>{targetLabel}
				</span>
				<span class="flex items-baseline gap-3 whitespace-nowrap tabular-nums">
					<span class="text-base font-semibold text-gray-600" aria-label="Current pace">
						{formatPace(runSpeedMps)}
					</span>
					<span class="text-3xl font-bold text-gray-900">
						{runDistanceM === null ? '–' : `${Math.round(runDistanceM)} m`}
					</span>
				</span>
			</div>
			<div class="mt-1 flex items-center justify-between text-sm">
				<span
					class={runAccuracyM !== null && runAccuracyM > RUN_CONTROL_RADIUS_M
						? 'font-semibold text-red-600'
						: 'text-gray-600'}
				>
					{runAccuracyM === null ? 'Waiting for GPS…' : `GPS ±${Math.round(runAccuracyM)} m`}
				</span>
				{#if runDwellMs > 0}
					<span class="font-semibold text-pink-700">In the control circle…</span>
				{/if}
			</div>
			<div class="mt-2 h-2 overflow-hidden rounded-full bg-gray-200">
				<div
					class="h-full bg-pink-600 transition-[width] duration-200"
					style={`width: ${Math.min(100, (runDwellMs / RUN_DWELL_MS) * 100)}%`}
				></div>
			</div>
			<div class="mt-3 flex gap-2">
				<button
					type="button"
					onpointerdown={startManualHold}
					onpointerup={cancelManualHold}
					onpointerleave={cancelManualHold}
					onpointercancel={cancelManualHold}
					oncontextmenu={(event) => event.preventDefault()}
					class="relative flex-1 touch-none overflow-hidden rounded-xl bg-pink-600 py-4 text-lg font-bold text-white select-none"
				>
					<span
						class="absolute inset-y-0 left-0 bg-pink-900"
						style={`width: ${Math.min(100, (manualHoldMs / MANUAL_PUNCH_HOLD_MS) * 100)}%`}
						aria-hidden="true"
					></span>
					<span class="relative">
						{manualHoldMs > 0
							? 'Keep holding…'
							: `Hold to punch ${runNextIndex >= lastIndex ? 'finish' : `control ${runNextIndex}`}`}
					</span>
				</button>
				<button
					type="button"
					onclick={() => showRunPosition()}
					disabled={runPositionVisible}
					title="Show my position and track for 5 seconds"
					aria-label="Show my position and track for 5 seconds"
					class="rounded-xl bg-blue-600 px-4 text-white disabled:bg-blue-300"
				>
					<span class="block text-xl leading-none">◎</span>
					<span class="block text-xs font-semibold">{runPositionVisible ? 'Shown' : 'Where?'}</span>
				</button>
				<button
					type="button"
					onclick={() => {
						if (confirm('End the run?')) stopRun();
					}}
					class="rounded-xl bg-gray-200 px-5 text-base font-semibold text-gray-800"
				>
					End
				</button>
			</div>
		{/if}
	</div>
{/if}
{#if error}
	<div
		class={`absolute z-[1002] rounded-lg bg-red-600 px-4 py-2 text-white shadow-lg ${
			runActive ? 'top-4 left-1/2 -translate-x-1/2' : 'bottom-4 left-4'
		}`}
	>
		{error}
	</div>
{/if}

<style>
	/* Sits above the Leaflet attribution in the bottom-right corner. */
	.map-scale {
		bottom: calc(1.75rem + env(safe-area-inset-bottom));
	}
	.run-bottom {
		bottom: max(1.5rem, env(safe-area-inset-bottom));
	}

	.run-panel {
		padding-bottom: max(1rem, env(safe-area-inset-bottom));
	}

	:global(html),
	:global(body) {
		margin: 0;
		padding: 0;
		overflow: hidden;
	}

	:global(.leaflet-container) {
		font-family: inherit;
	}

	/* Push the top-anchored Leaflet controls down so they clear the iOS/Android
	   notch and status bar (and any browser top chrome). Without this the
	   layer/zoom/location buttons can land under the safe-area inset on phones
	   and become hard to tap. */
	:global(.leaflet-top) {
		top: calc(env(safe-area-inset-top, 0px) + 100px);
	}

	:global(.leaflet-popup-content-wrapper) {
		border-radius: 8px;
	}

	:global(.leaflet-control-layers) {
		background: white;
		border-radius: 4px;
		box-shadow: 0 1px 5px rgba(0, 0, 0, 0.65);
	}

	:global(.leaflet-control-layers label) {
		padding: 6px 0;
		display: flex;
		align-items: center;
		gap: 8px;
	}

	:global(.leaflet-control-layers-selector) {
		width: 20px;
		height: 20px;
	}

	:global(.leaflet-bar) {
		border-radius: 4px;
		overflow: hidden;
	}

	:global(.leaflet-bar a) {
		background-color: white;
		color: #333;
		border-bottom: none;
		width: 36px;
		height: 36px;
		display: flex;
		align-items: center;
		justify-content: center;
		padding: 0;
	}

	:global(.leaflet-bar a:hover) {
		background-color: #f5f5f5;
	}

	:global(.leaflet-control-zoom a) {
		width: 44px !important;
		height: 44px !important;
		font-size: 24px !important;
		line-height: 44px !important;
	}

	/* Right-side custom controls match the left-side zoom buttons (44x44). */
	:global(.map-location-button),
	:global(.map-planner-button),
	:global(.map-trail-button),
	:global(.map-wakelock-button) {
		background-color: white;
		border: none;
		width: 44px;
		height: 44px;
		display: flex;
		align-items: center;
		justify-content: center;
		cursor: pointer;
		color: #333;
		transition: background-color 0.2s;
	}

	:global(.map-location-button:hover),
	:global(.map-planner-button:hover),
	:global(.map-trail-button:hover),
	:global(.map-wakelock-button:hover) {
		background-color: #f5f5f5;
	}

	:global(.map-location-button svg),
	:global(.map-planner-button svg),
	:global(.map-trail-button svg),
	:global(.map-wakelock-button svg) {
		width: 22px;
		height: 22px;
	}

	:global(.map-location-button.active) {
		background-color: #3b82f6;
		color: white;
	}

	:global(.map-trail-button.active) {
		background-color: #ef4444;
		color: white;
	}

	:global(.map-wakelock-button.active) {
		background-color: #f59e0b;
		color: white;
	}

	:global(.trail-line) {
		z-index: 100;
	}

	:global(.run-arrow-icon) {
		background: transparent;
		border: none;
		pointer-events: none;
	}

	:global(.control-edit-drag-icon) {
		background: transparent;
		border: none;
	}

	:global(.control-edit-drag-dot) {
		width: 26px;
		height: 26px;
		border: 3px solid #ec4899;
		border-radius: 9999px;
		background: rgba(236, 72, 153, 0.2);
		box-shadow: 0 0 0 2px rgba(255, 255, 255, 0.9);
	}

	:global(.leaflet-tooltip.course-control-label) {
		background: transparent;
		border: none;
		box-shadow: none;
		color: #ec4899;
		font-size: 20px;
		font-weight: 700;
		padding: 0;
		line-height: 1;
		text-shadow: 0 0 2px #ffffff, 0 0 6px #ffffff;
	}

	:global(.leaflet-tooltip.course-control-label::before) {
		display: none;
	}
</style>

