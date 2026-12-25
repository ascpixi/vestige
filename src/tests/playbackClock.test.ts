import { describe, expect, it } from "vitest";

import { formatTimecode, MAX_SEEK_TIME, parseTimecode, PlaybackClock, timelineLength } from "../transport";

/** Creates a clock which is driven by a fake audio context. */
function makeClock() {
    let contextTime = 12.5;

    return {
        clock: new PlaybackClock(() => contextTime),
        advance(seconds: number) {
            contextTime += seconds;
        }
    };
}

describe("playback clock", () => {
    it("only advances during playback", () => {
        const { clock, advance } = makeClock();
        advance(1);
        expect(clock.time).toBe(0);

        clock.play();
        advance(2);
        expect(clock.time).toBe(2);
    });

    it("continues from where it was paused", () => {
        const { clock, advance } = makeClock();
        clock.play();
        advance(2);
        clock.pause();
        advance(10);
        expect(clock.time).toBe(2);

        clock.play();
        advance(1);
        expect(clock.time).toBe(3);
    });

    it("can be moved while playing and while paused", () => {
        const { clock, advance } = makeClock();
        clock.seek(30);
        expect(clock.time).toBe(30);

        clock.play();
        advance(1);
        expect(clock.time).toBe(31);

        clock.seek(5);
        advance(1);
        expect(clock.time).toBe(6);
    });

    it("clamps times outside of the supported range", () => {
        const { clock } = makeClock();
        clock.seek(-5);
        expect(clock.time).toBe(0);

        clock.seek(Infinity);
        expect(clock.time).toBe(MAX_SEEK_TIME);
    });
});

describe("timeline length", () => {
    it("always leaves space after the current time", () => {
        expect(timelineLength(59, 60)).toBe(60);
        expect(timelineLength(60, 60)).toBe(120);
        expect(timelineLength(500, 60)).toBe(960);
    });

    it("matches the duration before it passes", () => {
        expect(timelineLength(0, 240)).toBe(240);
    });
});

describe("timecodes", () => {
    it("can be formatted", () => {
        expect(formatTimecode(5)).toBe("00:05");
        expect(formatTimecode(90)).toBe("01:30");
        expect(formatTimecode(6000)).toBe("100:00");
    });

    it("can be parsed", () => {
        expect(parseTimecode("01:30")).toBe(90);
        expect(parseTimecode(" 5:00 ")).toBe(300);
        expect(parseTimecode("45")).toBe(45);
    });

    it("are rejected when invalid", () => {
        expect(parseTimecode("")).toBeNaN();
        expect(parseTimecode("1:")).toBeNaN();
        expect(parseTimecode("-1:30")).toBeNaN();
        expect(parseTimecode("abc")).toBeNaN();
    });
});
