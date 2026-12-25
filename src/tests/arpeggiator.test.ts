import { describe, expect, it } from "vitest";

import { arpNotesOfStep, arpPitchRange, CLASSIC_PRESETS, CUSTOM_PRESET, makeNeutralLanes, RANDOM_PRESET, resizeLoop, rotateLoop, SHUFFLE_PRESET, TRANCE_PRESETS } from "../arpeggio";
import { graphFromExisting, NOTE_INPUT_HID_MAIN, NOTE_OUTPUT_HID, NoteEvent } from "../graph";
import { VESTIGE_NODE_SERIALIZERS } from "../nodes";
import { ArpeggiatorGenerator, createArpeggiatorNode } from "../nodes/note/ArpeggiatorNode";
import { createKeyboardNode } from "../nodes/note/KeyboardNode";
import { deserializeNode, SerializedNode, serializeNode } from "../serializer";
import { mapFromSingle, range } from "../util";

import { createMockInstrumentNode } from "./nodes/MockInstrumentNode";

/** The interval at which the graph is traced during playback, in seconds. */
const TRACE_INTERVAL = 1 / 96;

const C_MAJOR = [60, 64, 67];

/** Creates an arpeggiator where each step lasts for one second. */
function makeGenerator(attributes: Partial<ArpeggiatorGenerator> = {}) {
    return Object.assign(new ArpeggiatorGenerator(), { speed: 1, ...attributes });
}

function play(gen: ArpeggiatorGenerator, time: number, chord = C_MAJOR) {
    return gen.generate(time, mapFromSingle(NOTE_INPUT_HID_MAIN, chord));
}

/** Gets the notes that are played in the middle of each step. */
function playSteps(gen: ArpeggiatorGenerator, count: number, chord = C_MAJOR) {
    return range(count).map(step => play(gen, step + 0.5, chord));
}

function getPreset(id: string) {
    return [...CLASSIC_PRESETS, ...TRANCE_PRESETS].find(x => x.id == id)!;
}

/** Counts how many times notes are started when `chord` is arpeggiated for the given time. */
function countStartedNotes(attributes: Partial<ArpeggiatorGenerator>, chord: number[], seconds: number) {
    const keyboard = createKeyboardNode(0, 0);
    const arpeggiator = createArpeggiatorNode(0, 0);
    const instrument = createMockInstrumentNode(0, 0);

    keyboard.data.generator.heldNotes = chord;
    Object.assign(arpeggiator.data.generator, attributes);

    const graph = graphFromExisting([keyboard, arpeggiator, instrument], [
        {
            id: "chord",
            source: keyboard.id,
            sourceHandle: NOTE_OUTPUT_HID,
            target: arpeggiator.id,
            targetHandle: NOTE_INPUT_HID_MAIN
        },
        {
            id: "notes",
            source: arpeggiator.id,
            sourceHandle: NOTE_OUTPUT_HID,
            target: instrument.id,
            targetHandle: NOTE_INPUT_HID_MAIN
        }
    ]);

    for (let time = 0; time < seconds - 0.01; time += TRACE_INTERVAL) {
        graph.traceGraph(time);
    }

    const events: NoteEvent[] = instrument.data.generator.acceptedEvents.flat();
    return events.filter(x => x.type == "NOTE_ON").length;
}

describe("arpeggiator", () => {
    it("plays the same notes as older versions", () => {
        function randomIndex(step: number) {
            const noise = Math.sin(step) * (Math.sin(456.341) * 456735.4352);
            return Math.floor((noise - Math.floor(noise)) * 3);
        }

        const steps = range(48);
        expect(playSteps(makeGenerator({ preset: "UP" }), 48))
            .toEqual(steps.map(x => [C_MAJOR[x % 3]]));

        expect(playSteps(makeGenerator({ preset: "DOWN" }), 48))
            .toEqual(steps.map(x => [C_MAJOR[2 - x % 3]]));

        expect(playSteps(makeGenerator({ preset: RANDOM_PRESET }), 48))
            .toEqual(steps.map(x => [C_MAJOR[randomIndex(x)]]));
    });

    it("orders the notes of presets", () => {
        const orders = {
            UP_DOWN: [0, 1, 2, 3, 2, 1],
            DOWN_UP: [3, 2, 1, 0, 1, 2],
            UP_DOWN_REPEAT: [0, 1, 2, 3, 3, 2, 1, 0],
            CONVERGE: [0, 3, 1, 2],
            DIVERGE: [2, 1, 3, 0],
            LOW_PEDAL: [0, 1, 0, 2, 0, 3],
            HIGH_PEDAL: [3, 0, 3, 1, 3, 2]
        };

        for (const [id, order] of Object.entries(orders)) {
            expect(getPreset(id).makeSteps(4, 4), id).toEqual(order.map(x => [x]));
        }
    });

    it("only has presets that work with chords of any size", () => {
        for (const preset of [...CLASSIC_PRESETS, ...TRANCE_PRESETS]) {
            for (const chordSize of range(1, 6)) {
                const notes = preset.makeSteps(chordSize * 2, chordSize).flat();

                expect(notes.length, preset.id).toBeGreaterThan(0);
                expect(notes.every(x => Number.isInteger(x) && x >= 0), preset.id).toBe(true);
            }
        }
    });

    it("plays every note once before repeating any when shuffling", () => {
        const gen = makeGenerator({ preset: SHUFFLE_PRESET, octaves: 2 });
        const notes = playSteps(gen, 12).flat();
        const expected = [60, 64, 67, 72, 76, 79];

        expect(notes.slice(0, 6).sort()).toEqual(expected);
        expect(notes.slice(6).sort()).toEqual(expected);
    });

    it("plays patterns defined by the user", () => {
        const gen = makeGenerator({
            preset: CUSTOM_PRESET,
            customSteps: [[0], [], [1, 2], [4]]
        });

        expect(playSteps(gen, 5)).toEqual([[60], [], [64, 67], [76], [60]]);
    });

    it("loops lanes independently of the pattern", () => {
        const gen = makeGenerator({
            lanes: { ...makeNeutralLanes(), octave: [0, 1], transpose: [0, 0, 0, -1] }
        });

        expect(playSteps(gen, 6).flat()).toEqual([60, 76, 67, 71, 64, 79]);
    });

    it("shortens and lengthens notes with the gate", () => {
        const gen = makeGenerator({ lanes: { ...makeNeutralLanes(), gate: [0.5, 2, 1, 1] } });

        expect(play(gen, 0.4)).toEqual([60]);
        expect(play(gen, 0.6)).toEqual([]);
        expect(play(gen, 2.5)).toEqual([64, 67]);
        expect(play(gen, 3.5)).toEqual([60]);
    });

    it("delays every other step when swinging", () => {
        const gen = makeGenerator({ swing: 0.5 });

        expect(play(gen, 1.2)).toEqual([60]);
        expect(play(gen, 1.3)).toEqual([64]);
        expect(play(gen, 2.1)).toEqual([67]);
    });

    it("plays repeated notes separately only if retriggering", () => {
        const attributes = { preset: "CHORD", speed: 0.125 };

        expect(countStartedNotes({ ...attributes, retrigger: true }, [60, 64], 1)).toBe(16);
        expect(countStartedNotes({ ...attributes, retrigger: false }, [60, 64], 1)).toBe(2);
    });

    it("always separates repeats within a single step", () => {
        const lanes = { ...makeNeutralLanes(), repeats: [3] };
        expect(countStartedNotes({ speed: 0.25, retrigger: false, lanes }, C_MAJOR, 1)).toBe(12);
    });

    it("only reports pitches within its range", () => {
        const lanes = { ...makeNeutralLanes(), octave: [0, -1, 2], transpose: [0, 7] };

        for (const { id } of [...CLASSIC_PRESETS, ...TRANCE_PRESETS]) {
            const gen = makeGenerator({ preset: id, octaves: 2, lanes });
            const { low, high } = arpPitchRange(gen, C_MAJOR, 0);
            const pitches = range(64).flatMap(x => arpNotesOfStep(gen, C_MAJOR, x)).map(x => x.pitch);

            expect(pitches.every(x => x >= low && x <= high), id).toBe(true);
        }
    });

    it("doesn't report a wider range than it has to", () => {
        // The highest note is always played an octave lower, and the lowest one an octave higher.
        const lanes = { ...makeNeutralLanes(), octave: [1, 0, -1] };
        const gen = makeGenerator({ lanes });
        const { low, high } = arpPitchRange(gen, C_MAJOR, 0);

        expect(low).toBe(55);
        expect(high).toBe(72);
    });

    it("ignores notes that aren't valid MIDI pitches", () => {
        const gen = makeGenerator({ octaves: 4 });
        expect(playSteps(gen, 4, [120])).toEqual([[120], [], [], []]);
    });

    it("resizes and rotates loops", () => {
        expect(resizeLoop([1, 2, 3], 5)).toEqual([1, 2, 3, 1, 2]);
        expect(resizeLoop([1, 2, 3], 2)).toEqual([1, 2]);
        expect(rotateLoop([1, 2, 3], 1)).toEqual([3, 1, 2]);
        expect(rotateLoop([1, 2, 3], -1)).toEqual([2, 3, 1]);
    });

    it("keeps its pattern when serialized", async () => {
        const node = createArpeggiatorNode(0, 0);
        Object.assign(node.data.generator, {
            preset: CUSTOM_PRESET,
            customSteps: [[0], [], [1, 2]],
            octaves: 3,
            lanes: { octave: [1], transpose: [0, 7], gate: [0.35], repeats: [1, 2, 4] },
            swing: 0.3,
            retrigger: false
        });

        const serialized = await serializeNode(node, VESTIGE_NODE_SERIALIZERS);
        const restored = await deserializeNode(serialized, VESTIGE_NODE_SERIALIZERS);
        expect(restored.data).toEqual(node.data);
    });

    it("loads nodes saved by older versions", async () => {
        const serialized: SerializedNode = {
            i: "id", t: "arpeggiator", x: 0, y: 0,
            d: { m: "DOWN", s: 0.5 }
        };

        const { data } = await deserializeNode(serialized, VESTIGE_NODE_SERIALIZERS);
        const gen = data.generator as ArpeggiatorGenerator;

        expect(play(gen, 0.25)).toEqual([67]);
        expect(play(gen, 0.75)).toEqual([64]);
        expect(gen.retrigger).toBe(false);
    });
});
