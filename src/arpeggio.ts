import { MAX_PITCH } from "./pianoRoll";
import { clamp, lcm, pickRandom, range, seedRng } from "./util";

/** The largest amount of steps that a user-defined pattern or lane can have. */
export const MAX_ARP_STEPS = 32;

/** The amount of steps in a single beat of the editor and the built-in patterns. */
export const STEPS_PER_BEAT = 4;

/** The largest amount of octaves that presets can span. */
export const MAX_ARP_OCTAVES = 4;

/** The amount of random steps that are displayed (and can be edited) at once. */
const RANDOM_STEPS = 16;

/** The longest gate, as a multiple of the length of a step. */
const MAX_GATE = 2;

/** The amount of past steps with notes that might still be playing. */
// Swing makes every other step up to 1.5x longer.
const MAX_SUSTAINED_STEPS = MAX_GATE * 1.5;

/** The smallest amount of semitones covered by the range returned from `arpPitchRange`. */
const MIN_PITCH_SPAN = 12;

/** The largest amount of steps that `arpPitchRange` goes through. */
// Only lanes with very unusual lengths (e.g. 32, 31 and 29) take longer than this to repeat.
const MAX_RANGE_STEPS = 4096;

/**
 * Represents the notes played by each step of a pattern. Notes are indices into the sorted
 * chord, starting from 0. Indices past the last note continue an octave higher. Steps without
 * any notes are rests.
 */
export type ArpSteps = number[][];

/** Represents a value that can be changed for each step of an arpeggio. */
export type ArpLaneId = "octave" | "transpose" | "gate" | "repeats";

/** Represents the values of all lanes. Each lane loops independently of the others. */
export type ArpLanes = Record<ArpLaneId, number[]>;

/** Describes the values that a lane can hold. */
export interface ArpLaneDescriptor {
    /** The user-friendly name of the lane. */
    name: string;

    /** The minimum value of the lane. */
    min: number;

    /** The maximum value of the lane. */
    max: number;

    /** The smallest increment of the values of the lane. */
    step: number;

    /** The value that doesn't affect the arpeggio in any way. */
    neutral: number;

    /** Formats a value of the lane. */
    format: (x: number) => string;
}

/** Formats a number with an explicit sign, e.g. `+2`. */
function formatOffset(x: number) {
    return x > 0 ? `+${x}` : `${x}`;
}

/** Describes all lanes of an arpeggio. */
export const ARP_LANES: Record<ArpLaneId, ArpLaneDescriptor> = {
    octave: { name: "octave", min: -2, max: 2, step: 1, neutral: 0, format: formatOffset },
    transpose: { name: "semitones", min: -12, max: 12, step: 1, neutral: 0, format: formatOffset },
    gate: {
        name: "gate",
        min: 0.05, max: MAX_GATE, step: 0.05,
        neutral: 1,
        format: x => `${Math.round(x * 100)}%`
    },
    repeats: { name: "repeats", min: 1, max: 4, step: 1, neutral: 1, format: x => `${x}x` }
};

/** The IDs of all lanes, in the order they should be displayed in. */
export const ARP_LANE_IDS = Object.keys(ARP_LANES) as ArpLaneId[];

/** Creates lanes that don't affect the arpeggio in any way. */
export function makeNeutralLanes(): ArpLanes {
    const makeLane = (id: ArpLaneId) => range(8).map(() => ARP_LANES[id].neutral);

    return {
        octave: makeLane("octave"),
        transpose: makeLane("transpose"),
        gate: makeLane("gate"),
        repeats: makeLane("repeats")
    };
}

/** Represents a built-in pattern, which adapts to the size of the chord. */
export interface ArpPreset {
    /** The identifier of the preset, used for serialization. */
    id: string;

    /** The user-friendly name of the preset. */
    name: string;

    /**
     * Creates the steps of the preset.
     *
     * @param noteCount The amount of notes to arpeggiate, across all octaves.
     * @param chordSize The amount of notes in the chord.
     */
    makeSteps(noteCount: number, chordSize: number): ArpSteps;
}

/** The ID used in place of a preset when the pattern is defined by the user. */
export const CUSTOM_PRESET = "CUSTOM";

/** The ID of the preset that plays a random note on each step. */
export const RANDOM_PRESET = "RANDOM";

/** The ID of the preset that plays all notes in a random order before repeating any of them. */
export const SHUFFLE_PRESET = "SHUFFLE";

/** Creates steps that play a single note each. `null` represents a rest. */
function melody(...notes: (number | null)[]): ArpSteps {
    return notes.map(x => x == null ? [] : [x]);
}

function up(noteCount: number) {
    return range(noteCount);
}

function down(noteCount: number) {
    return up(noteCount).reverse();
}

/** Alternates between the lowest and highest notes that weren't played yet. */
function converge(noteCount: number) {
    return range(noteCount).map(i => i % 2 == 0 ? i / 2 : noteCount - (i + 1) / 2);
}

/** Plays `pedal` before each of the given notes. */
function withPedal(pedal: number, notes: number[]) {
    return notes.length == 0 ? [pedal] : notes.flatMap(x => [pedal, x]);
}

/** Plays all notes at once in the given rhythm, where each `x` is a hit. */
function chordRhythm(rhythm: string, noteCount: number): ArpSteps {
    return [...rhythm].map(x => x == "x" ? up(noteCount) : []);
}

/** Presets that play the notes of a chord in a specific order. */
export const CLASSIC_PRESETS: ArpPreset[] = [
    { id: "UP", name: "up", makeSteps: n => melody(...up(n)) },
    { id: "DOWN", name: "down", makeSteps: n => melody(...down(n)) },
    {
        id: "UP_DOWN",
        name: "up & down",
        makeSteps: n => melody(...up(n), ...down(n).slice(1, -1))
    },
    {
        id: "DOWN_UP",
        name: "down & up",
        makeSteps: n => melody(...down(n), ...up(n).slice(1, -1))
    },
    {
        id: "UP_DOWN_REPEAT",
        name: "up & down (repeat ends)",
        makeSteps: n => melody(...up(n), ...down(n))
    },
    { id: "CONVERGE", name: "converge", makeSteps: n => melody(...converge(n)) },
    { id: "DIVERGE", name: "diverge", makeSteps: n => melody(...converge(n).reverse()) },
    {
        id: "LOW_PEDAL",
        name: "low pedal",
        makeSteps: n => melody(...withPedal(0, up(n).slice(1)))
    },
    {
        id: "HIGH_PEDAL",
        name: "high pedal",
        makeSteps: n => melody(...withPedal(n - 1, up(n).slice(0, -1)))
    },
    { id: "CHORD", name: "chord", makeSteps: n => [up(n)] }
];

/** Presets with rhythms and note orders that are common in trance. */
export const TRANCE_PRESETS: ArpPreset[] = [
    {
        id: "ROLLING",
        name: "rolling 3-3-3-3-4",
        makeSteps: () => melody(0, 1, 2, 0, 1, 2, 0, 1, 2, 0, 1, 2, 0, 1, 2, 3)
    },
    {
        id: "TRESILLO",
        name: "rolling 3-3-2",
        makeSteps: () => melody(0, 1, 2, 0, 1, 2, 0, 1)
    },
    {
        id: "UPLIFTING",
        name: "uplifting",
        makeSteps: () => melody(0, 2, 1, 2, 3, 2, 1, 2, 0, 2, 1, 2, 4, 3, 2, 1)
    },
    {
        id: "CLIMB",
        name: "climb",
        makeSteps: n => melody(...range(n).flatMap(i => [i, i + 1, i + 2, i + 1]))
    },
    {
        id: "OCTAVES",
        name: "octave bounce",
        makeSteps: (n, chordSize) => melody(...range(n).flatMap(i => [i, i + chordSize]))
    },
    {
        id: "PLUCK",
        name: "syncopated pluck",
        makeSteps: () => melody(
            3, null, 2, 3, null, 2, 3, null, 2, 3, null, 2, 4, null, 3, 2
        )
    },
    {
        id: "GATE",
        name: "trance gate",
        makeSteps: n => chordRhythm("x.xx.xx.x.xx.xxx", n)
    },
    {
        id: "OFFBEAT",
        name: "offbeat chords",
        makeSteps: n => chordRhythm("..x.", n)
    },
    {
        id: "ROLLING_BASS",
        name: "rolling bass",
        makeSteps: () => melody(null, 0, 0, 0)
    }
];

const PRESETS = [...CLASSIC_PRESETS, ...TRANCE_PRESETS];

/** Represents the parameters that determine which notes an arpeggio consists of. */
export interface Arpeggio {
    /** The ID of the current preset, or `CUSTOM_PRESET` if `customSteps` are played instead. */
    preset: string;

    /** The steps defined by the user. */
    customSteps: ArpSteps;

    /** The amount of octaves that presets span. Doesn't affect user-defined steps. */
    octaves: number;

    /** The values that are applied on top of each step. */
    lanes: ArpLanes;

    /** The amount by which every other step is delayed, in the range of 0.0 to 1.0. */
    swing: number;

    /** If `true`, a note that is repeated by consecutive steps is played again on each of them. */
    retrigger: boolean;

    /** The duration of a single step, in seconds. */
    readonly stepLength: number;
}

/** Represents a note of an arpeggio. All times are measured in steps. */
export interface ArpNote {
    /** The MIDI pitch of the note. */
    pitch: number;

    /** The step that the note belongs to. */
    step: number;

    /** The time at which the note starts. */
    start: number;

    /** The time at which the note ends. */
    end: number;
}

/** Gets the element of a looping array that corresponds to the given step. */
export function atStep<T>(values: T[], step: number) {
    return values[step % values.length];
}

/** Changes the length of a looping array. Added elements continue the loop. */
export function resizeLoop<T>(values: T[], length: number) {
    return range(length).map(i => atStep(values, i));
}

/** Moves all elements of a looping array by the given amount of steps. */
export function rotateLoop<T>(values: T[], amount: number) {
    return values.map((_, i) => atStep(values, i - amount + values.length));
}

/** Gets the MIDI pitch of the note with the given index. `chord` should be sorted. */
export function arpNotePitch(chord: number[], index: number) {
    return atStep(chord, index) + Math.floor(index / chord.length) * 12;
}

function fract(x: number) {
    return x - Math.floor(x);
}

function randomNote(step: number, stepLength: number, noteCount: number) {
    // https://www.desmos.com/calculator/rgyhezrleq
    const minute = Math.floor((step + 0.5) * stepLength / 64) + 1;
    const noise = fract(Math.sin(step) * (Math.sin(minute * 456.341) * 456735.4352));
    return Math.floor(noise * noteCount);
}

/**
 * Gets the steps that are played around the given step. `start` is the step that the
 * first of the returned ones corresponds to.
 */
export function arpStepsAround(
    arp: Arpeggio,
    chordSize: number,
    step: number
): { steps: ArpSteps, start: number } {
    const noteCount = chordSize * arp.octaves;

    if (arp.preset == RANDOM_PRESET) {
        const start = step - step % RANDOM_STEPS;
        const notes = range(RANDOM_STEPS).map(i => randomNote(start + i, arp.stepLength, noteCount));
        return { steps: melody(...notes), start };
    }

    if (arp.preset == SHUFFLE_PRESET) {
        const start = step - step % noteCount;
        const notes = pickRandom(range(noteCount), noteCount, seedRng(start));
        return { steps: melody(...notes), start };
    }

    // Projects saved by newer versions might use presets we don't know about.
    const preset = PRESETS.find(x => x.id == arp.preset) ?? PRESETS[0];
    const steps = arp.preset == CUSTOM_PRESET
        ? arp.customSteps
        : preset.makeSteps(noteCount, chordSize);

    if (steps.length == 0)
        return { steps: [[]], start: step };

    return { steps, start: step - step % steps.length };
}

/** Gets the time at which the given step starts, with swing applied. */
function stepStart(arp: Arpeggio, step: number) {
    return step % 2 == 0 ? step : step + arp.swing / 2;
}

/** Gets the notes that start on the given step. `chord` should be sorted. */
export function arpNotesOfStep(arp: Arpeggio, chord: number[], step: number): ArpNote[] {
    if (chord.length == 0 || step < 0)
        return [];

    const { octave, transpose, gate, repeats } = arp.lanes;
    const offset = atStep(octave, step) * 12 + atStep(transpose, step);

    const { steps, start } = arpStepsAround(arp, chord.length, step);
    const pitches = steps[step - start]
        .map(index => arpNotePitch(chord, index) + offset)
        .filter(pitch => pitch >= 0 && pitch <= MAX_PITCH);

    const repeatCount = atStep(repeats, step);
    const repeatLength = (stepStart(arp, step + 1) - stepStart(arp, step)) / repeatCount;

    // Repeats would blend together if they were any longer.
    const maxGate = repeatCount == 1 ? MAX_GATE : 1;
    const noteLength = repeatLength * Math.min(atStep(gate, step), maxGate);

    return range(repeatCount).flatMap(i => {
        const noteStart = stepStart(arp, step) + i * repeatLength;

        // Chords might contain the same note in different octaves, which overlap once extended.
        return [...new Set(pitches)].map(pitch => ({
            pitch,
            step,
            start: noteStart,
            end: noteStart + noteLength
        }));
    });
}

/**
 * Gets the pitches that are held down at the given position. Notes that are about to be
 * played again are released up to `gap` early.
 *
 * @param arp The arpeggio to get the pitches of.
 * @param chord The sorted MIDI pitches of the chord to arpeggiate.
 * @param position The time since the start of playback, in steps.
 * @param gap The time between two consecutive notes of the same pitch, in steps.
 */
export function heldArpPitches(arp: Arpeggio, chord: number[], position: number, gap: number) {
    const step = Math.floor(position);
    const notes = range(step - MAX_SUSTAINED_STEPS, step + 1)
        .flatMap(x => arpNotesOfStep(arp, chord, x));

    const held = new Set<number>();

    for (const note of notes) {
        if (position < note.start || position >= note.end)
            continue;

        const nextStarts = notes
            .filter(x => x.pitch == note.pitch && x.start > position)
            .filter(x => arp.retrigger || x.step == note.step)
            .map(x => x.start);

        // Notes that are shorter than the gap still have to be audible.
        const next = Math.min(...nextStarts);
        const release = next - Math.min(gap, (next - note.start) / 2);

        if (position < release) {
            held.add(note.pitch);
        }
    }

    return [...held];
}

/**
 * Gets the lowest and highest pitch that the arpeggio can reach, extended to at least an
 * octave. `chord` should be sorted, and have at least one note.
 */
export function arpPitchRange(arp: Arpeggio, chord: number[], step: number) {
    const isRandom = arp.preset == RANDOM_PRESET || arp.preset == SHUFFLE_PRESET;
    const { octave, transpose } = arp.lanes;

    // Any note can end up on any step when they're random.
    const steps = isRandom
        ? [range(chord.length * arp.octaves)]
        : arpStepsAround(arp, chord.length, step).steps;

    // The arpeggio only repeats once the pattern and all lanes start over at the same time.
    const cycle = lcm(lcm(steps.length, octave.length), transpose.length);

    const pitches = range(Math.min(cycle, MAX_RANGE_STEPS)).flatMap(i => {
        const offset = atStep(octave, i) * 12 + atStep(transpose, i);
        return atStep(steps, i).map(x => arpNotePitch(chord, x) + offset);
    });

    const played = pitches.length == 0 ? chord : pitches;
    const lowest = Math.min(...played);
    const highest = Math.max(...played);
    const padding = Math.max(0, MIN_PITCH_SPAN - (highest - lowest)) / 2;

    return {
        low: clamp(lowest - Math.floor(padding), 0, MAX_PITCH),
        high: clamp(highest + Math.ceil(padding), 0, MAX_PITCH)
    };
}
