import 'leaflet';

declare module 'leaflet' {
	interface MapOptions {
		rotate?: boolean;
		bearing?: number;
		touchRotate?: boolean;
		rotateControl?: boolean | Record<string, unknown>;
	}

	interface Map {
		setBearing(theta: number, options?: { animate?: boolean }): void;
		getBearing(): number;
	}
}
