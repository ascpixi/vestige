import { describe, expect, it } from "vitest";

import { contrastRatio, oklabToRgb, Rgb, rgbToOklab } from "../colorUtil";
import { pickNodeColors } from "../vst/nodeColors";
import { EditorCapture } from "../vst/plugin";

const WIDTH = 64;
const HEIGHT = 48;

function makeCapture(colorAt: (x: number, y: number) => Rgb): EditorCapture {
    const pixels: number[] = [];

    for (let y = 0; y < HEIGHT; y++) {
        for (let x = 0; x < WIDTH; x++) {
            const color = colorAt(x, y);
            pixels.push(color.r, color.g, color.b, 255);
        }
    }

    return { width: WIDTH, height: HEIGHT, pixels };
}

function parseHex(hex: string): Rgb {
    return {
        r: parseInt(hex.slice(1, 3), 16),
        g: parseInt(hex.slice(3, 5), 16),
        b: parseInt(hex.slice(5, 7), 16)
    };
}

const SLATE: Rgb = { r: 42, g: 47, b: 53 };
const BLUE: Rgb = { r: 40, g: 140, b: 230 };
const WHITE: Rgb = { r: 255, g: 255, b: 255 };
const GREY: Rgb = { r: 200, g: 200, b: 200 };

describe("colorUtil", () => {
    it("converts to OKLab and back", () => {
        const back = oklabToRgb(rgbToOklab(BLUE));

        expect(back.r).toBeCloseTo(BLUE.r, 3);
        expect(back.g).toBeCloseTo(BLUE.g, 3);
        expect(back.b).toBeCloseTo(BLUE.b, 3);
    });

    it("measures contrast the way WCAG does", () => {
        expect(contrastRatio(WHITE, { r: 0, g: 0, b: 0 })).toBeCloseTo(21);
        expect(contrastRatio(WHITE, WHITE)).toBeCloseTo(1);
    });
});

describe("pickNodeColors", () => {
    it("takes the surface from the top edge, and finds the accent", () => {
        // A dark title bar over a lighter body, with a blue panel in it.
        const colors = pickNodeColors(makeCapture((x, y) => {
            if (y < 4)
                return SLATE;

            return x > 40 && y > 20 ? BLUE : GREY;
        }));

        expect(colors.surface).toBe("#2a2f35");
        expect(colors.text).toBe("#ffffff");
        expect(colors.accent).not.toBeNull();
        expect(colors.accentText).not.toBeNull();

        const accent = parseHex(colors.accent!);
        expect(accent.b).toBeGreaterThan(accent.r);
        expect(contrastRatio(accent, SLATE)).toBeGreaterThanOrEqual(3);
    });

    it("leaves out the accent when the editor has no colorful parts", () => {
        const colors = pickNodeColors(makeCapture((x, y) => (x + y) % 7 == 0 ? GREY : WHITE));

        expect(colors.surface).toBe("#ffffff");
        expect(colors.text).toBe("#171717");
        expect(colors.accent).toBeNull();
    });

    it("leaves out the accent when it's the surface color", () => {
        const colors = pickNodeColors(makeCapture(() => BLUE));
        expect(colors.accent).toBeNull();
    });

    it("darkens light accents until they stand out on light surfaces", () => {
        const yellow: Rgb = { r: 250, g: 230, b: 60 };
        const colors = pickNodeColors(makeCapture((_x, y) => y > 30 ? yellow : WHITE));

        expect(colors.accent).not.toBeNull();
        expect(contrastRatio(parseHex(colors.accent!), WHITE)).toBeGreaterThanOrEqual(3);
    });

    it("ignores transparent pixels", () => {
        const capture = makeCapture(() => SLATE);
        for (let i = 3; i < WIDTH * 4; i += 4) {
            // We make the first row transparent, which zeroes its premultiplied colors too.
            capture.pixels.fill(0, i - 3, i + 1);
        }

        expect(pickNodeColors(capture).surface).toBe("#2a2f35");
    });
});
