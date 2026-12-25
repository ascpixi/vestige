import * as tone from "tone";
import { describe, expect, it } from "vitest";

import { CycleWaveform } from "../components/viz/CycleWaveform";
import { SIGNAL_INPUT_HID_MAIN, unaryAudioDestination } from "../graph";
import { addPoint, applyTension, movePoint, removePoint, setTension, ShapePoints, shapeValueAt, tensionThrough } from "../lfoShape";
import { VESTIGE_NODE_SERIALIZERS } from "../nodes";
import { createVolumeLfoNode, VolumeLfoAudioEffect } from "../nodes/effect/VolumeLfoNode";
import { deserializeNode, serializeNode } from "../serializer";
import { range } from "../util";

const RISING: ShapePoints = [
    { x: 0, y: 0, tension: 0 },
    { x: 1, y: 1, tension: 0 }
];

/** A shape that's silent for the first half of the cycle. */
const GATE: ShapePoints = [
    { x: 0, y: 0, tension: 0 },
    { x: 0.5, y: 0, tension: 0 },
    { x: 0.5, y: 1, tension: 0 },
    { x: 1, y: 1, tension: 0 }
];

/**
 * Renders a constant signal of 1.0 that goes through a volume LFO. The returned function gets the
 * volume of the signal at the given time.
 */
async function renderVolume(
    seconds: number,
    attributes: Partial<VolumeLfoAudioEffect>,
    onTick?: (effect: VolumeLfoAudioEffect, time: number) => void
) {
    const buffer = await tone.Offline(context => {
        const effect = Object.assign(new VolumeLfoAudioEffect(), attributes);
        effect.connectTo(unaryAudioDestination(context.destination));

        const input = new tone.Signal(1);
        effect.getConnectDestination(SIGNAL_INPUT_HID_MAIN).accept(input);

        context.on("tick", () => {
            onTick?.(effect, context.now());
            effect.onTick(context.now());
        });
    }, seconds, 1, 48000);

    const samples = buffer.getChannelData(0);
    return (time: number) => samples[Math.round(time * 48000)];
}

describe("LFO shape", () => {
    it("interpolates between points", () => {
        expect(shapeValueAt(RISING, 0)).toBe(0);
        expect(shapeValueAt(RISING, 0.25)).toBeCloseTo(0.25);
        expect(shapeValueAt(GATE, 0.49)).toBe(0);
        expect(shapeValueAt(GATE, 0.5)).toBe(1);
    });

    it("bends lines, without changing their ends", () => {
        for (const tension of [-1, -0.3, 0.3, 1]) {
            expect(applyTension(0, tension)).toBe(0);
            expect(applyTension(1, tension)).toBe(1);
        }

        expect(applyTension(0.5, 0.3)).toBeLessThan(0.5);
        expect(applyTension(0.5, -0.3)).toBeGreaterThan(0.5);
    });

    it("finds the tension of a line that goes through a value", () => {
        expect(applyTension(0.5, tensionThrough(0, 1, 0.2))).toBeCloseTo(0.2);

        const falling: ShapePoints = [
            { x: 0, y: 0.8, tension: tensionThrough(0.8, 0.2, 0.3) },
            { x: 1, y: 0.2, tension: 0 }
        ];

        expect(shapeValueAt(falling, 0.5)).toBeCloseTo(0.3);
        expect(tensionThrough(0, 1, 0)).toBe(1);
        expect(tensionThrough(0, 1, 2)).toBe(-1);
        expect(tensionThrough(1, 1, 0.5)).toBe(0);
    });

    it("keeps the shape when a point is added on a line, and then removed", () => {
        const bent = setTension(RISING, 0, 0.4);
        const { points, idx } = addPoint(bent, 0.3, shapeValueAt(bent, 0.3));

        expect(idx).toBe(1);
        expect(points.length).toBe(3);

        for (const step of range(100)) {
            expect(shapeValueAt(points, step / 100)).toBeCloseTo(shapeValueAt(bent, step / 100));
        }

        expect(removePoint(points, 1)[0].tension).toBeCloseTo(0.4);
    });

    it("adds points at the ends of the cycle", () => {
        expect(addPoint(RISING, 0, 1).points.map(point => point.y)).toEqual([0, 1, 1]);
        expect(addPoint(RISING, 1, 0).points.map(point => point.y)).toEqual([0, 0, 1]);
    });

    it("keeps points in order, and the ends in place", () => {
        expect(movePoint(GATE, 1, 0.9, 2)[1]).toMatchObject({ x: 0.5, y: 1 });
        expect(movePoint(GATE, 0, 0.3, 0.7)[0]).toMatchObject({ x: 0, y: 0.7 });
        expect(removePoint(GATE, 0)).toEqual(GATE);
        expect(removePoint(GATE, 3)).toEqual(GATE);
    });
});

describe("volume LFO", () => {
    it("follows the shape, in sync with the tempo", async () => {
        // At 60 BPM, a quarter note lasts for exactly one second.
        const volumeAt = await renderVolume(3, { points: RISING, bpm: 60, division: "1/4" });

        for (const time of [0.1, 0.5, 0.9, 1.25, 2.75]) {
            expect(volumeAt(time)).toBeCloseTo(time % 1, 2);
        }
    });

    it("can last for any amount of time", async () => {
        const volumeAt = await renderVolume(1.5, { points: GATE, sync: false, length: 0.7 });

        expect(volumeAt(0.3)).toBeCloseTo(0);
        expect(volumeAt(0.4)).toBeCloseTo(1);
        expect(volumeAt(0.8)).toBeCloseTo(0);
        expect(volumeAt(1.1)).toBeCloseTo(1);
    });

    it("affects the signal according to its scale", async () => {
        function setScale(effect: VolumeLfoAudioEffect, time: number) {
            effect.scale.gain.value = time < 1 ? 0.25 : 0;
        }

        const volumeAt = await renderVolume(2, { points: GATE, sync: false, length: 1 }, setScale);

        expect(volumeAt(0.25)).toBeCloseTo(0.75);
        expect(volumeAt(0.75)).toBeCloseTo(1);
        expect(volumeAt(1.25)).toBeCloseTo(1);
    });

    it("stays in phase when it's changed during playback", async () => {
        function change(effect: VolumeLfoAudioEffect, time: number) {
            effect.points = time < 0.6 ? GATE : RISING;
            effect.length = time < 1.3 ? 1 : 0.5;
        }

        const volumeAt = await renderVolume(2, { sync: false }, change);

        expect(volumeAt(0.55)).toBeCloseTo(1);
        expect(volumeAt(0.8)).toBeCloseTo(0.8, 2);
        expect(volumeAt(1.2)).toBeCloseTo(0.2, 2);
        expect(volumeAt(1.4)).toBeCloseTo(0.8, 2);
        expect(volumeAt(1.6)).toBeCloseTo(0.2, 2);
    });

    it("keeps its settings when it's saved", async () => {
        const node = createVolumeLfoNode(0, 0);
        node.data.grid = "1/8t";
        node.data.effect.scale.gain.value = 0.5;
        Object.assign(node.data.effect, { points: GATE, sync: false, length: 2.5, bpm: 93, division: "2bar" });

        const serialized = await serializeNode(node, VESTIGE_NODE_SERIALIZERS);
        const { data } = await deserializeNode(serialized, VESTIGE_NODE_SERIALIZERS) as typeof node;

        expect(data.grid).toBe("1/8t");
        expect(data.effect.scale.gain.value).toBeCloseTo(0.5);
        expect(data.effect.points).toEqual(GATE);
        expect(data.effect).toMatchObject({ sync: false, length: 2.5, bpm: 93, division: "2bar" });
    });
});

describe("cycle waveform", () => {
    it("replaces the previous cycle as new samples arrive", () => {
        const waveform = new CycleWaveform();
        const cycleLength = 5120;

        waveform.record(new Float32Array(cycleLength).fill(0.5), 0, cycleLength);
        expect(waveform.highs.every(x => x == 0.5)).toBe(true);

        waveform.record(new Float32Array(cycleLength / 2).fill(-0.25), cycleLength, cycleLength);
        expect(waveform.lows[0]).toBe(-0.25);
        expect(waveform.highs[255]).toBe(-0.25);
        expect(waveform.highs[256]).toBe(0.5);
    });

    it("keeps the loudest samples of each column", () => {
        const waveform = new CycleWaveform();
        const spikes = [0, 0, 0, 1, 0, -0.5, 0, 0];
        const samples = Float32Array.from(range(512 * 8), i => spikes[i % 8]);

        waveform.record(samples.subarray(0, 100), 0, samples.length);
        waveform.record(samples.subarray(100), 100, samples.length);

        expect(waveform.highs.every(x => x == 1)).toBe(true);
        expect(waveform.lows.every(x => x == -0.5)).toBe(true);
    });
});
