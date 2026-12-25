import { chroma, colorDistance, contrastRatio, Oklab, oklabToRgb, Rgb, rgbToOklab, toHex } from "../colorUtil";
import { clamp } from "../util";
import { EditorCapture } from "./plugin";

/** Represents the colors of a VST node. */
export interface NodeColors {
    /** The background color of the node. */
    surface: string;

    /** The color of text drawn over `surface`. */
    text: string;

    /** The color of controls, like sliders, or `null` if the editor has no distinct one. */
    accent: string | null;

    /** The color of text drawn over `accent`, or `null` if there's no accent color. */
    accentText: string | null;
}

/**
 * The fraction of the editor's height, from its top edge, that we pick the surface color
 * from. This is the part right below the title bar of the node.
 */
const SURFACE_STRIP = 0.08;

/** The minimum alpha of a pixel for its color to count, out of 255. */
const MIN_ALPHA = 200;

/** The size of the OKLab cells that we group colors into, along the lightness axis. */
const GROUP_LIGHTNESS = 0.05;

/** The size of the OKLab cells that we group colors into, along the `a` and `b` axes. */
const GROUP_HUE = 0.025;

/** The minimum OKLab chroma of an accent color. */
const MIN_ACCENT_CHROMA = 0.08;

/** The minimum part of the editor an accent color has to cover, in the range of 0.0 to 1.0. */
const MIN_ACCENT_SHARE = 0.005;

/** The minimum OKLab distance between an accent color and the surface color. */
const MIN_ACCENT_DISTANCE = 0.12;

const MIN_ACCENT_CONTRAST = 3;

/** The OKLab lightness step we use while adjusting the contrast of an accent color. */
const ACCENT_LIGHTNESS_STEP = 0.02;

// `DARK_TEXT` is the text color of the rest of Vestige.
const DARK_TEXT: Rgb = { r: 0x17, g: 0x17, b: 0x17 };
const LIGHT_TEXT: Rgb = { r: 0xff, g: 0xff, b: 0xff };

/** The local storage key of the cached plugin colors. */
const CACHE_KEY = "vestige-plugin-colors";

/** Represents a group of similar colors. */
interface ColorGroup {
    /** The average of the colors in the group. */
    color: Oklab;

    /** The number of pixels in the group. */
    count: number;
}

/** Picks the colors of a VST node from the given capture of its plugin's editor. */
export function pickNodeColors(capture: EditorCapture): NodeColors {
    const stripRows = Math.max(1, Math.round(capture.height * SURFACE_STRIP));
    const stripGroups = groupColors(opaqueColors(capture, stripRows));
    const allGroups = groupColors(opaqueColors(capture, capture.height));

    // The Rust side shouldn't send fully transparent captures, but we'd rather not
    // crash if it ever does.
    const surfaceGroup = stripGroups[0] ?? allGroups[0];
    if (!surfaceGroup)
        return { surface: "#ffffff", text: toHex(DARK_TEXT), accent: null, accentText: null };

    const surface = oklabToRgb(surfaceGroup.color);
    const text = readableOn(surface);

    const accent = pickAccent(allGroups, surfaceGroup.color, surface);

    return {
        surface: toHex(surface),
        text: toHex(text),
        accent: accent ? toHex(accent) : null,
        accentText: accent ? toHex(readableOn(accent)) : null
    };
}

/** Returns `true` if `a` and `b` are the same set of colors; otherwise, `false`. */
export function sameNodeColors(a: NodeColors, b: NodeColors) {
    return a.surface == b.surface
        && a.text == b.text
        && a.accent == b.accent
        && a.accentText == b.accentText;
}

function opaqueColors(capture: EditorCapture, rows: number): Oklab[] {
    const colors: Oklab[] = [];
    const end = Math.min(rows, capture.height) * capture.width * 4;

    for (let i = 0; i < end; i += 4) {
        const alpha = capture.pixels[i + 3];
        if (alpha < MIN_ALPHA)
            continue;

        // The pixels have premultiplied alpha.
        const scale = 255 / alpha;

        colors.push(rgbToOklab({
            r: capture.pixels[i] * scale,
            g: capture.pixels[i + 1] * scale,
            b: capture.pixels[i + 2] * scale
        }));
    }

    return colors;
}

/** Groups similar colors together, returning the groups from the largest to the smallest. */
function groupColors(colors: Oklab[]): ColorGroup[] {
    const groups = new Map<string, ColorGroup>();

    for (const color of colors) {
        const key = [
            Math.round(color.l / GROUP_LIGHTNESS),
            Math.round(color.a / GROUP_HUE),
            Math.round(color.b / GROUP_HUE)
        ].join();

        const group = groups.get(key);
        if (!group) {
            groups.set(key, { color: { ...color }, count: 1 });
            continue;
        }

        // We keep a running average of the colors in the group.
        group.count++;
        group.color.l += (color.l - group.color.l) / group.count;
        group.color.a += (color.a - group.color.a) / group.count;
        group.color.b += (color.b - group.color.b) / group.count;
    }

    return [...groups.values()].sort((x, y) => y.count - x.count);
}

function pickAccent(groups: ColorGroup[], surface: Oklab, surfaceRgb: Rgb): Rgb | null {
    const total = groups.reduce((sum, x) => sum + x.count, 0);

    const candidates = groups.filter(group =>
        chroma(group.color) >= MIN_ACCENT_CHROMA &&
        group.count / total >= MIN_ACCENT_SHARE &&
        colorDistance(group.color, surface) >= MIN_ACCENT_DISTANCE
    );

    // We prefer colorful groups that cover more of the editor.
    const score = (group: ColorGroup) => chroma(group.color) * Math.sqrt(group.count / total);
    const best = candidates.sort((x, y) => score(y) - score(x))[0];
    if (!best)
        return null;

    return withContrast(best.color, surfaceRgb, MIN_ACCENT_CONTRAST);
}

/**
 * Returns `color`, made lighter or darker until its contrast ratio against `background`
 * is at least `ratio`. If that can't be done, returns the closest match.
 */
function withContrast(color: Oklab, background: Rgb, ratio: number): Rgb {
    // We move towards whichever of black and white stands out more on the background.
    const direction = readableOn(background) == LIGHT_TEXT ? 1 : -1;

    let adjusted = color;
    while (contrastRatio(oklabToRgb(adjusted), background) < ratio) {
        const lightness = clamp(adjusted.l + direction * ACCENT_LIGHTNESS_STEP);
        if (lightness == adjusted.l)
            break;

        adjusted = { ...adjusted, l: lightness };
    }

    return oklabToRgb(adjusted);
}

function readableOn(background: Rgb) {
    return contrastRatio(LIGHT_TEXT, background) > contrastRatio(DARK_TEXT, background)
        ? LIGHT_TEXT
        : DARK_TEXT;
}

function cacheKey(path: string, name: string) {
    // Bundles can contain more than one plugin, so we include the name.
    return `${path}|${name}`;
}

function readCache(): Record<string, NodeColors> {
    try {
        return JSON.parse(localStorage.getItem(CACHE_KEY) ?? "{}");
    }
    catch {
        // The cache is only there to show the right colors sooner, so we can start over.
        return {};
    }
}

/**
 * Gets the cached colors of the plugin named `name` in the bundle at `path`, or `null`
 * if there are none.
 */
export function cachedNodeColors(path: string, name: string): NodeColors | null {
    return readCache()[cacheKey(path, name)] ?? null;
}

/** Caches the colors of the plugin named `name` in the bundle at `path`. See `cachedNodeColors`. */
export function cacheNodeColors(path: string, name: string, colors: NodeColors) {
    const cache = readCache();
    cache[cacheKey(path, name)] = colors;
    localStorage.setItem(CACHE_KEY, JSON.stringify(cache));
}
