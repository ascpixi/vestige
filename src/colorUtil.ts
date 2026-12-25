import { clamp } from "./util";

/** Represents an RGB color. */
export interface Rgb {
    r: number;
    g: number;
    b: number;
}

/**
 * Represents a color in the OKLab color space.
 */
export interface Oklab {
    l: number;
    a: number;
    b: number;
}

function toLinear(channel: number) {
    const x = channel / 255;
    return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
}

function fromLinear(x: number) {
    const encoded = x <= 0.0031308 ? x * 12.92 : 1.055 * x ** (1 / 2.4) - 0.055;
    return clamp(encoded) * 255;
}

/** Converts an sRGB color to OKLab. */
// Attribution: https://bottosson.github.io/posts/oklab/
export function rgbToOklab(color: Rgb): Oklab {
    const r = toLinear(color.r);
    const g = toLinear(color.g);
    const b = toLinear(color.b);

    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);

    return {
        l: 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
        a: 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
        b: 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s
    };
}

/** Converts an OKLab color to sRGB. */
export function oklabToRgb(color: Oklab): Rgb {
    const l = (color.l + 0.3963377774 * color.a + 0.2158037573 * color.b) ** 3;
    const m = (color.l - 0.1055613458 * color.a - 0.0638541728 * color.b) ** 3;
    const s = (color.l - 0.0894841775 * color.a - 1.2914855480 * color.b) ** 3;

    return {
        r: fromLinear(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
        g: fromLinear(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
        b: fromLinear(-0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s)
    };
}

/** Returns the chroma (saturation) of an OKLab color. */
export function chroma(color: Oklab) {
    return Math.hypot(color.a, color.b);
}

/** Returns the perceptual distance between two OKLab colors. */
export function colorDistance(x: Oklab, y: Oklab) {
    return Math.hypot(x.l - y.l, x.a - y.a, x.b - y.b);
}

/** Returns the relative luminance of a color, as defined by WCAG 2, in the range of [0; 1]. */
export function luminance(color: Rgb) {
    return 0.2126 * toLinear(color.r) + 0.7152 * toLinear(color.g) + 0.0722 * toLinear(color.b);
}

/**
 * Returns the WCAG 2 contrast ratio between two colors, which ranges from 1
 * (identical colors) to 21 (black and white).
 */
export function contrastRatio(x: Rgb, y: Rgb) {
    const lighter = Math.max(luminance(x), luminance(y));
    const darker = Math.min(luminance(x), luminance(y));
    return (lighter + 0.05) / (darker + 0.05);
}

/** Formats a color as a CSS hex color, e.g. `#1e90ff`. */
export function toHex(color: Rgb) {
    const channel = (x: number) => Math.round(x).toString(16).padStart(2, "0");
    return `#${channel(color.r)}${channel(color.g)}${channel(color.b)}`;
}
