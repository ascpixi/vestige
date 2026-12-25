import { describe, expect, it } from "vitest";

import { graphFromExisting, NOTE_INPUT_HID_MAIN, NOTE_OUTPUT_HID, NoteEvent } from "../graph";
import { deserializeNode, serializeNode } from "../serializer";
import { VESTIGE_NODE_SERIALIZERS } from "../nodes";
import { createPianoRollNode, PianoRollGenerator } from "../nodes/note/PianoRollNode";
import { beatsToTicks, moveNotes, repeatNotes, resizeNotes, TICKS_PER_BEAT } from "../pianoRoll";
import { NOTE_DIVISIONS } from "../transport";
import { range } from "../util";

import { createMockInstrumentNode } from "./nodes/MockInstrumentNode";

/** The interval at which the graph is traced during playback, in seconds. */
const TRACE_INTERVAL = 1 / 96;

/** Creates a note, with its start and length given in beats. */
function note(pitch: number, start: number, length: number) {
    return { pitch, start: beatsToTicks(start), length: beatsToTicks(length) };
}

/** Creates a piano roll at 120 BPM, where a single beat lasts half a second. */
function makeGenerator(beats: number, attributes: Partial<PianoRollGenerator> = {}) {
    return Object.assign(new PianoRollGenerator(), {
        length: beatsToTicks(beats),
        bpm: 120,
        ...attributes
    });
}

describe("piano roll", () => {
    it("represents all note divisions exactly", () => {
        for (const { beats } of NOTE_DIVISIONS) {
            expect(beats * TICKS_PER_BEAT).toBeCloseTo(beatsToTicks(beats), 9);
        }
    });

    it("plays notes at its tempo", () => {
        const gen = makeGenerator(4, { notes: [note(60, 0, 1), note(64, 0, 2), note(67, 3, 1)] });

        expect(gen.generate(0.25)).toEqual([60, 64]);
        expect(gen.generate(0.75)).toEqual([64]);
        expect(gen.generate(1.25)).toEqual([]);
        expect(gen.generate(1.75)).toEqual([67]);

        gen.bpm = 60;
        expect(gen.generate(1.75)).toEqual([64]);
    });

    it("only repeats when looping", () => {
        const gen = makeGenerator(3, { notes: [note(60, 0, 1)] });
        expect(gen.generate(1.75)).toEqual([60]);

        gen.loop = false;
        expect(gen.generate(0.25)).toEqual([60]);
        expect(gen.generate(1.75)).toEqual([]);
        expect(gen.lastPosition).toBeNull();
    });

    it("stays in sync with piano rolls of other lengths", () => {
        const short = makeGenerator(3, { notes: [note(60, 0, 0.5)] });
        const long = makeGenerator(4, { notes: [note(60, 0, 0.5)] });

        // Patterns of 3 and 4 beats start together every 12 beats.
        const sharedBeats = range(24).filter(beat => {
            const time = beat * 0.5 + 0.01;
            return short.generate(time).length != 0 && long.generate(time).length != 0;
        });

        expect(sharedBeats).toEqual([0, 12]);
    });

    it("ignores notes outside of the pattern", () => {
        const gen = makeGenerator(2, { notes: [note(60, 1, 8), note(64, 2, 1)] });

        expect(gen.generate(0.75)).toEqual([60]);
        expect(gen.generate(1.25)).toEqual([]);
    });

    it("plays repeated notes separately", () => {
        const roll = createPianoRollNode(0, 0);
        const instrument = createMockInstrumentNode(0, 0);

        // The last note is followed by the first one when the pattern loops.
        Object.assign(roll.data.generator, makeGenerator(1, {
            notes: range(4).map(x => note(60, x / 4, 1 / 4))
        }));

        const graph = graphFromExisting([roll, instrument], [{
            id: "edge",
            source: roll.id,
            sourceHandle: NOTE_OUTPUT_HID,
            target: instrument.id,
            targetHandle: NOTE_INPUT_HID_MAIN
        }]);

        for (let time = 0; time < 0.99; time += TRACE_INTERVAL) {
            graph.traceGraph(time);
        }

        const events: NoteEvent[] = instrument.data.generator.acceptedEvents.flat();
        expect(events.filter(x => x.type == "NOTE_ON").length).toBe(8);
    });

    it("plays its first note again after playback is restarted", () => {
        const roll = createPianoRollNode(0, 0);
        const instrument = createMockInstrumentNode(0, 0);
        roll.data.generator.notes = [note(60, 0, 4)];

        const graph = graphFromExisting([roll, instrument], [{
            id: "edge",
            source: roll.id,
            sourceHandle: NOTE_OUTPUT_HID,
            target: instrument.id,
            targetHandle: NOTE_INPUT_HID_MAIN
        }]);

        graph.traceGraph(0);
        graph.releaseNotes();
        graph.traceGraph(0);

        const events: NoteEvent[] = instrument.data.generator.acceptedEvents.flat();
        expect(events.map(x => x.type)).toEqual(["NOTE_ON", "NOTE_OFF", "NOTE_ON"]);
    });

    it("keeps moved notes inside of the pattern", () => {
        const notes = [note(60, 1, 1), note(126, 2, 1)];
        const step = beatsToTicks(1);
        const length = beatsToTicks(4);

        expect(moveNotes(notes, beatsToTicks(8), 12, step, length))
            .toEqual([note(61, 2, 1), note(127, 3, 1)]);

        expect(moveNotes(notes, beatsToTicks(-8), -100, step, length))
            .toEqual([note(0, 0, 1), note(66, 1, 1)]);
    });

    it("doesn't shorten notes below a single step", () => {
        const notes = [note(60, 0, 2), note(62, 0, 0.25)];

        expect(resizeNotes(notes, beatsToTicks(-4), beatsToTicks(0.5)))
            .toEqual([note(60, 0, 0.5), note(62, 0, 0.25)]);
    });

    it("repeats notes up to the end of the pattern", () => {
        const notes = [note(60, 0, 1), note(62, 1, 0.75)];

        expect(repeatNotes(notes, beatsToTicks(0.5), beatsToTicks(3)))
            .toEqual([note(60, 2, 1)]);
    });

    it("keeps its pattern when serialized", async () => {
        const roll = createPianoRollNode(0, 0);
        Object.assign(roll.data.generator, {
            notes: [note(60, 0, 1 / 3), note(64, 1.5, 2)],
            length: beatsToTicks(7),
            loop: false,
            bpm: 93.5,
            division: "1/8t"
        });

        const serialized = await serializeNode(roll, VESTIGE_NODE_SERIALIZERS);
        const restored = await deserializeNode(serialized, VESTIGE_NODE_SERIALIZERS);

        expect(restored.data).toEqual(roll.data);
    });
});
