import { divisionBeats } from "./transport";
import { clamp, last } from "./util";

/** The amount of ticks in a single beat (quarter note). */
// This is the smallest number that makes every division in `NOTE_DIVISIONS` a whole amount of ticks.
export const TICKS_PER_BEAT = 840;

/** The highest MIDI pitch. */
export const MAX_PITCH = 127;

/** The time between two consecutive notes of the same pitch, in seconds. */
// Instruments only see a repeated note if the graph gets traced at least once while it's released.
// This should be larger than the interval between two traces.
export const REPEAT_GAP = 0.025;

/** Represents a single note of a `Pattern`. */
export interface PatternNote {
    /** The MIDI pitch of the note. */
    pitch: number;

    /** The time at which the note starts, in ticks. */
    start: number;

    /** The length of the note, in ticks. */
    length: number;
}

/** Represents a sequence of notes that can be edited with a piano roll. */
export interface Pattern {
    /** The notes of the pattern, in no particular order. Notes past the end aren't played. */
    notes: PatternNote[];

    /** The length of the pattern, in ticks. */
    length: number;

    /** If `true`, the pattern starts over after it ends. */
    loop: boolean;
}

/** Converts beats (quarter notes) to a whole amount of ticks. */
export function beatsToTicks(beats: number) {
    return Math.round(beats * TICKS_PER_BEAT);
}

/** Converts an amount of time, in seconds, to ticks at the given tempo. */
export function secondsToTicks(seconds: number, bpm: number) {
    return seconds * (bpm / 60) * TICKS_PER_BEAT;
}

/** Gets the length of the note division with the given ID, in ticks. */
export function divisionTicks(id: string) {
    return beatsToTicks(divisionBeats(id));
}

/** Rounds `ticks` to the closest multiple of `step`. */
export function snapTicks(ticks: number, step: number) {
    return Math.round(ticks / step) * step;
}

/** Returns the time at which the given note ends, in ticks. */
export function noteEnd(note: PatternNote) {
    return note.start + note.length;
}

/**
 * Converts the time since the start of playback, in ticks, to a position in the pattern.
 * Returns `null` if the pattern has already ended.
 */
export function patternPosition(pattern: Pattern, ticks: number) {
    if (pattern.loop)
        return ticks % pattern.length;

    return ticks < pattern.length ? ticks : null;
}

/** Gets the time at which the given pitch is next played after `position`, in ticks. */
function nextStart(pattern: Pattern, pitch: number, position: number) {
    const starts = pattern.notes
        .filter(x => x.pitch == pitch && x.start < pattern.length)
        .map(x => {
            if (x.start > position)
                return x.start;

            return pattern.loop ? x.start + pattern.length : Infinity;
        });

    return Math.min(...starts);
}

/**
 * Gets the pitches that are held down at the given position of the pattern. Pitches that
 * are about to be played again are released up to `gap` ticks early.
 */
export function heldPitches(pattern: Pattern, position: number, gap: number) {
    const held = new Set<number>();

    for (const note of pattern.notes) {
        const end = Math.min(noteEnd(note), pattern.length);
        if (position < note.start || position >= end)
            continue;

        // Notes that are shorter than the gap still have to be audible.
        const next = nextStart(pattern, note.pitch, position);
        const release = next - Math.min(gap, (next - note.start) / 2);

        if (next == Infinity || position < release) {
            held.add(note.pitch);
        }
    }

    return [...held];
}

/** Gets the topmost note at the given position and pitch, if any. */
export function noteAt(notes: PatternNote[], position: number, pitch: number): PatternNote | undefined {
    return last(notes.filter(x =>
        x.pitch == pitch &&
        x.start <= position &&
        noteEnd(x) > position
    ));
}

/**
 * Returns copies of the given notes, moved by an amount of ticks and semitones. The notes
 * always keep their distance from each other, and never start outside of the pattern.
 *
 * @param notes The notes to move.
 * @param ticks The amount of ticks to move the notes by. Should be a multiple of `step`.
 * @param semitones The amount of semitones to transpose the notes by.
 * @param step The length of a single grid cell, in ticks.
 * @param patternLength The length of the pattern the notes belong to, in ticks.
 */
export function moveNotes(
    notes: PatternNote[],
    ticks: number,
    semitones: number,
    step: number,
    patternLength: number
): PatternNote[] {
    const starts = notes.map(x => x.start);
    const pitches = notes.map(x => x.pitch);

    // We only move by whole steps, so that notes don't leave the grid at the end of the pattern.
    const ticksUntilEnd = Math.max(0, patternLength - 1 - Math.max(...starts));
    const maxTicks = Math.floor(ticksUntilEnd / step) * step;

    const movedTicks = clamp(ticks, -Math.min(...starts), maxTicks);
    const movedSemitones = clamp(
        semitones,
        -Math.min(...pitches),
        MAX_PITCH - Math.max(...pitches)
    );

    return notes.map(x => ({
        ...x,
        start: x.start + movedTicks,
        pitch: x.pitch + movedSemitones
    }));
}

/**
 * Returns copies of the given notes, lengthened by an amount of ticks. Notes are never
 * shortened below `minLength`, unless they already were shorter than that.
 */
export function resizeNotes(notes: PatternNote[], ticks: number, minLength: number): PatternNote[] {
    return notes.map(x => ({
        ...x,
        length: Math.max(x.length + ticks, Math.min(x.length, minLength))
    }));
}

/**
 * Returns copies of the given notes, placed right after the originals. Copies that would
 * start after the end of the pattern are left out.
 */
export function repeatNotes(notes: PatternNote[], step: number, patternLength: number): PatternNote[] {
    const start = Math.min(...notes.map(x => x.start));
    const end = Math.max(...notes.map(noteEnd));
    const span = Math.ceil((end - start) / step) * step;

    return notes
        .map(x => ({ ...x, start: x.start + span }))
        .filter(x => x.start < patternLength);
}
