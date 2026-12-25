import { clamp } from "./util";

/**
 * Represents a musical note division, relative to the tempo of a node.
 */
export interface NoteDivision {
    /** The identifier of the division, used for serialization. */
    id: string;

    /** A user-friendly label of the division. */
    label: string;

    /** The length of the division, in beats (quarter notes). */
    beats: number;
}

/** Represents an object with a parameter that can be synced to a tempo. */
export interface TempoSynced {
    /** If `true`, the parameter follows `division` instead of its free value. */
    sync: boolean;

    /** The identifier of the note division the parameter is set to. */
    division: string;

    /** The tempo that `division` is relative to, in beats per minute. */
    bpm: number;
}

/** All note divisions available for tempo-synchronized parameters, from longest to shortest. */
export const NOTE_DIVISIONS: NoteDivision[] = [
    { id: "8bar", label: "8 bars", beats: 32 },
    { id: "4bar", label: "4 bars", beats: 16 },
    { id: "2bar", label: "2 bars", beats: 8 },
    { id: "1bar", label: "1 bar", beats: 4 },
    { id: "1/2.", label: "1/2 dotted", beats: 3 },
    { id: "1/2", label: "1/2", beats: 2 },
    { id: "1/2t", label: "1/2 triplet", beats: 4 / 3 },
    { id: "1/4.", label: "1/4 dotted", beats: 1.5 },
    { id: "1/4", label: "1/4", beats: 1 },
    { id: "1/4t", label: "1/4 triplet", beats: 2 / 3 },
    { id: "1/8.", label: "1/8 dotted", beats: 0.75 },
    { id: "1/8", label: "1/8", beats: 0.5 },
    { id: "1/8q", label: "1/8 quintuplet", beats: 2 / 5 },
    { id: "1/8t", label: "1/8 triplet", beats: 1 / 3 },
    { id: "1/8s", label: "1/8 septuplet", beats: 2 / 7 },
    { id: "1/16.", label: "1/16 dotted", beats: 0.375 },
    { id: "1/16", label: "1/16", beats: 0.25 },
    { id: "1/16q", label: "1/16 quintuplet", beats: 1 / 5 },
    { id: "1/16t", label: "1/16 triplet", beats: 1 / 6 },
    { id: "1/16s", label: "1/16 septuplet", beats: 1 / 7 },
    { id: "1/32", label: "1/32", beats: 0.125 }
];

export const MIN_BPM = 20;
export const MAX_BPM = 300;

/** The tempo that new nodes start with, in beats per minute. */
export const DEFAULT_BPM = 120;

// Every node keeps its own tempo, but all of them share a single clock that starts at
// the beginning of the composition. We align all grids to that point, which keeps nodes with
// different tempos in phase with each other - e.g. 120 BPM and 60 BPM meet on every beat
// of the latter, and 90 BPM against 120 BPM forms a 3:4 polyrhythm.

/** Clamps a tempo to the supported range. */
export function clampBpm(bpm: number) {
    return clamp(bpm, MIN_BPM, MAX_BPM);
}

/** Gets the length of the note division with the given ID, in beats (quarter notes). */
export function divisionBeats(id: string) {
    // Projects saved by newer versions might use divisions we don't know about. We treat
    // these as quarter notes.
    return NOTE_DIVISIONS.find(x => x.id == id)?.beats ?? 1;
}

/** Gets the length of the note division with the given ID at the given tempo, in seconds. */
export function divisionLength(id: string, bpm: number) {
    return divisionBeats(id) * (60 / bpm);
}

/** Gets the note division closest to the given length (in seconds) at the given tempo. */
export function closestDivision(seconds: number, bpm: number) {
    // We perceive lengths logarithmically: twice as long is as far away as half as long.
    function distance(division: NoteDivision) {
        return Math.abs(Math.log(division.beats * (60 / bpm) / seconds));
    }

    return NOTE_DIVISIONS
        .reduce((best, division) => distance(division) < distance(best) ? division : best)
        .id;
}

/** The latest time that playback can be moved to, in seconds. */
export const MAX_SEEK_TIME = 24 * 60 * 60;

/** The duration of a new composition, in seconds. */
export const DEFAULT_DURATION = 60;

/** Clamps the duration of a composition, in seconds, to the supported range. */
export function clampDuration(duration: number) {
    return clamp(duration, 1, MAX_SEEK_TIME);
}

/**
 * Gets the length of a timeline that can display the given time, in seconds. This is the same
 * as `duration`, unless `time` is past it.
 */
export function timelineLength(time: number, duration: number) {
    let length = duration;

    // Playback doesn't stop after the duration passes, so there always has to be some space
    // left after `time`.
    while (length <= time) {
        length *= 2;
    }

    return length;
}

/** Converts an amount of seconds to a `MM:SS` timecode, e.g. `90` becomes `"01:30"`. */
export function formatTimecode(seconds: number) {
    const minutes = Math.floor(seconds / 60);
    const parts = [minutes, Math.floor(seconds % 60)];
    return parts.map(x => x.toString().padStart(2, "0")).join(":");
}

/**
 * Inverse of `formatTimecode`. Numbers without a colon are treated as seconds. Returns `NaN`
 * if the timecode is invalid.
 */
export function parseTimecode(timecode: string) {
    const matches = timecode.trim().match(/^(?:(\d+):)?(\d+)$/);
    if (!matches)
        return NaN;

    const [, minutes, seconds] = matches;
    return Number(minutes ?? 0) * 60 + Number(seconds);
}

/**
 * Represents the current time of the composition, which advances during playback, and can
 * be freely changed.
 */
export class PlaybackClock {
    private readonly now: () => number;
    private pausedTime = 0;

    // The value of `now()` that corresponds to the start of the composition. If `null`, the
    // clock is paused.
    private startedAt: number | null = null;

    /** Creates a new paused clock. `now` should return the time of the audio context, in seconds. */
    constructor(now: () => number) {
        this.now = now;
    }

    /** The time since the start of the composition, in seconds. */
    get time() {
        return this.startedAt == null ? this.pausedTime : this.now() - this.startedAt;
    }

    /** Continues from the time at which the clock was last paused. */
    play() {
        this.startedAt ??= this.now() - this.pausedTime;
    }

    /** Pauses the clock, keeping its current time. */
    pause() {
        this.pausedTime = this.time;
        this.startedAt = null;
    }

    /** Changes the current time, in seconds. Times outside of the supported range are clamped. */
    seek(time: number) {
        this.pausedTime = clamp(time, 0, MAX_SEEK_TIME);

        if (this.startedAt != null) {
            this.startedAt = this.now() - this.pausedTime;
        }
    }
}
