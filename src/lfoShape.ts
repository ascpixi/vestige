import { clamp, invLerp, last, lerp } from "./util";

/** Represents a single point of an LFO shape. */
export interface ShapePoint {
    /** The position of the point in the cycle, from 0.0 (its start) to 1.0 (its end). */
    x: number;

    /** The value of the LFO at the point, from 0.0 to 1.0. */
    y: number;

    /**
     * The curvature of the line that goes from this point to the next one, from -1.0 to 1.0.
     * If 0, the line is straight. Lines with a positive tension change the fastest near their
     * end, and ones with a negative tension change the fastest near their start.
     */
    tension: number;
}

/**
 * Represents a single cycle of an LFO, as points ordered by their position. The first and last
 * points are always at the start and end of the cycle. Shapes should never be mutated.
 */
export type ShapePoints = ShapePoint[];

/** The exponent of a line with the highest tension. */
const MAX_EXPONENT = 12;

/** Lines with an exponent smaller than this are considered to be straight. */
const MIN_EXPONENT = 1e-3;

/**
 * Returns how far a line with the given tension is between the values of its two points, where
 * `t` is the position on the line. All values are in the range of 0.0 to 1.0.
 */
export function applyTension(t: number, tension: number) {
    const exponent = tension * MAX_EXPONENT;
    if (Math.abs(exponent) < MIN_EXPONENT)
        return t;

    return Math.expm1(exponent * t) / Math.expm1(exponent);
}

/** Gets the tension of a line that goes from `from` to `to`, and reaches `middle` halfway through. */
export function tensionThrough(from: number, to: number, middle: number) {
    if (from == to)
        return 0;

    // This is the inverse of `applyTension(0.5, tension)`. It's infinite when the middle is at
    // either of the ends, but clamping takes care of that.
    const progress = invLerp(from, to, middle);
    return clamp(2 * Math.log(1 / progress - 1) / MAX_EXPONENT, -1, 1);
}

/** Gets the value of the line between two neighboring points, where `t` is the position on the line. */
export function valueBetween(from: ShapePoint, to: ShapePoint, t: number) {
    return lerp(from.y, to.y, applyTension(t, from.tension));
}

/** Gets the value of the shape at the given `phase` of the cycle, which should be lower than 1.0. */
export function shapeValueAt(points: ShapePoints, phase: number) {
    // Multiple points can share a position, in which case the value changes instantly. We always
    // pick the last one of them.
    const nextIdx = points.findIndex(point => point.x > phase);
    if (nextIdx == -1)
        return last(points).y;

    const from = points[nextIdx - 1];
    const to = points[nextIdx];
    return valueBetween(from, to, (phase - from.x) / (to.x - from.x));
}

/** Returns `true` if the given point is the first or last one of the shape. */
export function isEndpoint(points: ShapePoints, idx: number) {
    return idx == 0 || idx == points.length - 1;
}

/** Changes a single point, without affecting the original shape. */
function withPoint(points: ShapePoints, idx: number, changes: Partial<ShapePoint>): ShapePoints {
    return points.map((point, i) => i == idx ? { ...point, ...changes } : point);
}

/**
 * Returns a copy of the shape with an additional point at the given position, alongside the
 * index of that point.
 */
export function addPoint(points: ShapePoints, x: number, y: number) {
    const nextIdx = points.findIndex(point => point.x > x);
    const idx = nextIdx == -1 ? points.length - 1 : nextIdx;

    const from = points[idx - 1];
    const to = points[idx];
    const t = from.x == to.x ? 1 : (x - from.x) / (to.x - from.x);

    // Any part of an exponential curve is also an exponential curve. If we split the tension
    // proportionally, the shape stays the same when the new point lies on the existing line.
    return {
        idx,
        points: [
            ...points.slice(0, idx - 1),
            { ...from, tension: from.tension * t },
            { x, y, tension: from.tension * (1 - t) },
            ...points.slice(idx)
        ]
    };
}

/** Returns a copy of the shape without the given point. The first and last points can't be removed. */
export function removePoint(points: ShapePoints, idx: number): ShapePoints {
    if (isEndpoint(points, idx))
        return points;

    const previous = points[idx - 1];
    const tension = clamp(previous.tension + points[idx].tension, -1, 1);

    return withPoint(points, idx - 1, { tension }).filter((_, i) => i != idx);
}

/**
 * Returns a copy of the shape with the given point moved to a new position. Points can't be moved
 * past their neighbors, and the first and last points can only be moved vertically.
 */
export function movePoint(points: ShapePoints, idx: number, x: number, y: number): ShapePoints {
    const movedX = isEndpoint(points, idx)
        ? points[idx].x
        : clamp(x, points[idx - 1].x, points[idx + 1].x);

    return withPoint(points, idx, { x: movedX, y: clamp(y) });
}

/** Returns a copy of the shape with a different tension of the line that starts at the given point. */
export function setTension(points: ShapePoints, idx: number, tension: number): ShapePoints {
    return withPoint(points, idx, { tension });
}
