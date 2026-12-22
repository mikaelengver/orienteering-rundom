// Sounds for run mode. Each event has its own shape so it can be told apart
// without looking at the phone, also on top of music:
//   start  – the start clock: three short pips, then one long higher tone
//   punch  – a control unit: a click, then two quick bright beeps going up
//   finish – a short brass fanfare that ends on a held chord
//
// The sounds are rendered to samples up front, so they can be driven close to
// full scale without clipping in the audio output.

export type RunSound = 'start' | 'punch' | 'finish';

type Note = {
	/** Seconds from the beginning of the sound. */
	at: number;
	/** Length in seconds, including the fade out. */
	length: number;
	/** Fundamental frequencies in Hz, played together. */
	frequencies: number[];
	/** Relative level of each harmonic, starting with the fundamental. */
	harmonics: number[];
	level?: number;
};

// Phone speakers are weak below about 800 Hz and hearing is most sensitive
// around 2–4 kHz, so every sound carries much of its energy there.
const PIP = [1, 0.5, 0.35];
const BEEP = [1, 0.25];
const BRASS = [0.7, 1, 0.9, 0.7, 0.5, 0.3];

const NOTES: Record<RunSound, Note[]> = {
	start: [
		{ at: 0, length: 0.13, frequencies: [1047], harmonics: PIP },
		{ at: 0.4, length: 0.13, frequencies: [1047], harmonics: PIP },
		{ at: 0.8, length: 0.13, frequencies: [1047], harmonics: PIP },
		{ at: 1.2, length: 0.75, frequencies: [2093], harmonics: PIP }
	],
	punch: [
		{ at: 0.03, length: 0.14, frequencies: [2637], harmonics: BEEP },
		{ at: 0.2, length: 0.28, frequencies: [3520], harmonics: BEEP }
	],
	finish: [
		{ at: 0, length: 0.15, frequencies: [784], harmonics: BRASS },
		{ at: 0.17, length: 0.15, frequencies: [784], harmonics: BRASS },
		{ at: 0.34, length: 0.15, frequencies: [784], harmonics: BRASS },
		{ at: 0.51, length: 0.32, frequencies: [1047], harmonics: BRASS },
		{ at: 0.85, length: 0.17, frequencies: [784], harmonics: BRASS },
		{ at: 1.04, length: 1.1, frequencies: [1047, 1319, 1568], harmonics: BRASS }
	]
};

const VIBRATIONS: Record<RunSound, number[]> = {
	start: [100, 300, 100, 300, 100, 300, 500],
	punch: [250],
	finish: [200, 100, 200, 100, 400]
};

const PEAK = 0.97;
const ATTACK_S = 0.004;
const RELEASE_S = 0.05;
// How hard notes are pushed into the soft limiter: higher is louder but rougher.
const DRIVE = 1.8;
const CLICK_S = 0.025;
// A punch sound that comes later than this would only confuse the runner.
const MAX_DELAY_MS = 2000;

export function renderRunSound(sound: RunSound, sampleRate: number): Float32Array<ArrayBuffer> {
	const notes = NOTES[sound];
	const duration = Math.max(...notes.map((note) => note.at + note.length));
	const samples = new Float32Array(Math.ceil(duration * sampleRate));

	for (const { at, length, frequencies, harmonics, level = 1 } of notes) {
		const first = Math.round(at * sampleRate);
		const count = Math.min(Math.floor(length * sampleRate), samples.length - first);
		const total = frequencies.length * harmonics.reduce((sum, value) => sum + value, 0);
		for (let i = 0; i < count; i++) {
			const t = i / sampleRate;
			let value = 0;
			for (const frequency of frequencies) {
				harmonics.forEach((amount, h) => {
					value += amount * Math.sin(2 * Math.PI * frequency * (h + 1) * t);
				});
			}
			const envelope = Math.min(1, t / ATTACK_S, (length - t) / RELEASE_S);
			samples[first + i] += Math.tanh((value / total) * DRIVE * 2) * envelope * level;
		}
	}

	if (sound === 'punch') {
		// The mechanical click of the punch: a very short burst of noise.
		const count = Math.floor(CLICK_S * sampleRate);
		for (let i = 0; i < count; i++) {
			samples[i] += (Math.random() * 2 - 1) * (1 - i / count) ** 3;
		}
	}

	let max = 0;
	for (const value of samples) max = Math.max(max, Math.abs(value));
	for (let i = 0; i < samples.length; i++) samples[i] *= PEAK / max;
	return samples;
}

export type RunSounds = {
	/** Unlock audio. Call inside a user gesture, or mobile browsers stay silent. */
	prime: () => void;
	play: (sound: RunSound) => void;
	dispose: () => void;
};

export function createRunSounds(): RunSounds {
	// One shared context: browsers cap how many a page may create.
	let context: AudioContext | null = null;
	let playing: AudioBufferSourceNode | null = null;
	const buffers = new Map<RunSound, AudioBuffer>();

	const prime = () => {
		const AudioContextCtor =
			window.AudioContext ||
			(window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
		if (!AudioContextCtor) return;
		if (!context || context.state === 'closed') {
			// Tell iOS to mix with other apps, so the runner's music keeps playing.
			// "playback" would also sound in silent mode, but it pauses the music.
			const { audioSession } = navigator as Navigator & { audioSession?: { type: string } };
			if (audioSession) audioSession.type = 'ambient';
			context = new AudioContextCtor();
			buffers.clear();
			for (const sound of Object.keys(NOTES) as RunSound[]) {
				const samples = renderRunSound(sound, context.sampleRate);
				const buffer = context.createBuffer(1, samples.length, context.sampleRate);
				buffer.copyToChannel(samples, 0);
				buffers.set(sound, buffer);
			}
		}
		// Not only "suspended": iOS uses "interrupted" after a call or Siri.
		if (context.state !== 'running') void context.resume().catch(() => {});
	};

	// iOS can leave the context stopped after the app was in the background.
	const handleVisibility = () => {
		if (context && document.visibilityState === 'visible') prime();
	};
	document.addEventListener('visibilitychange', handleVisibility);

	const playBuffer = async (sound: RunSound) => {
		prime();
		const target = context;
		if (!target) return;
		if (target.state !== 'running') {
			const requestedAt = Date.now();
			try {
				await target.resume();
			} catch {
				return;
			}
			if (target !== context || Date.now() - requestedAt > MAX_DELAY_MS) return;
		}
		const source = target.createBufferSource();
		source.buffer = buffers.get(sound) ?? null;
		source.connect(target.destination);
		// Two sounds at full level would clip, so a new one replaces the last.
		playing?.stop();
		playing = source;
		source.start();
	};

	return {
		prime,
		play: (sound) => {
			void playBuffer(sound);
			if ('vibrate' in navigator) navigator.vibrate(VIBRATIONS[sound]);
		},
		dispose: () => {
			document.removeEventListener('visibilitychange', handleVisibility);
			if (context && context.state !== 'closed') void context.close().catch(() => {});
			context = null;
			playing = null;
		}
	};
}
