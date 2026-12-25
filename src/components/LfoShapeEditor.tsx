import * as tone from "tone";
import React, { useRef } from "react";

import { formatMilliseconds } from "../audioUtil";
import { addPoint, isEndpoint, movePoint, removePoint, setTension, ShapePoint, ShapePoints, tensionThrough, valueBetween } from "../lfoShape";
import { clamp, distanceSqr, lerp, Point, range, sqr } from "../util";

import { drawCycleWaveform, useCycleWaveform } from "./viz/CycleWaveform";
import { clearViz, drawDot, hLine, LABEL_MARGIN, pointOnCanvas, strokePoints, VIZ_COLORS, VizCanvas, vizLabel, vLine } from "./viz/VizCanvas";

const EDITOR_HEIGHT = 200;

/** The distance between the shape and the edges of the canvas, in pixels. */
const PADDING = 10;

/** The furthest distance from which points and tension handles can be grabbed, in pixels. */
const GRAB_RADIUS = 9;

const HANDLE_RADIUS = 3;
const HIGHLIGHT_RADIUS = 7;

/** Lines narrower than this don't have enough room for a tension handle, in pixels. */
const MIN_HANDLE_SPACE = 20;

/** Grid lines that are closer to each other than this aren't displayed, in pixels. */
const MIN_GRID_SPACING = 4;

/** Represents a part of the shape that the user can drag. */
interface Target {
  /** If `"TENSION"`, the target is the handle of the line that starts at the point. */
  kind: "POINT" | "TENSION";

  /** The index of the point. */
  idx: number;
}

/** Represents an ongoing movement of a `Target`. */
interface Drag {
  target: Target;

  /** The distance between the pointer and the center of the target. */
  offset: Point;
}

/** Represents the size of the area that the shape is displayed on, in pixels. */
interface Size {
  width: number;
  height: number;
}

function toPixels({ x, y }: Point, { width, height }: Size): Point {
  return { x: x * width, y: (1 - y) * height };
}

/** Gets the center of the tension handle between two neighboring points. */
function handlePosition(from: ShapePoint, to: ShapePoint): Point {
  return {
    x: lerp(from.x, to.x, 0.5),
    y: valueBetween(from, to, 0.5)
  };
}

/** Gets all points and tension handles that are displayed when the editor has the given size. */
function getTargets(points: ShapePoints, size: Size) {
  const handles = range(points.length - 1)
    .filter(i => {
      const isWide = (points[i + 1].x - points[i].x) * size.width >= MIN_HANDLE_SPACE;
      return isWide && points[i].y != points[i + 1].y;
    })
    .map(idx => ({
      target: { kind: "TENSION", idx } as Target,
      center: toPixels(handlePosition(points[idx], points[idx + 1]), size)
    }));

  const dots = points.map((point, idx) => ({
    target: { kind: "POINT", idx } as Target,
    center: toPixels(point, size)
  }));

  return { dots, handles };
}

/** Creates the points of a curve that goes through the entire shape. */
function traceShape(points: ShapePoints, width: number): Point[] {
  return range(points.length - 1).flatMap(i => {
    const from = points[i];
    const to = points[i + 1];
    const segments = Math.max(1, Math.ceil((to.x - from.x) * width));

    return range(0, segments).map(segment => ({
      x: lerp(from.x, to.x, segment / segments),
      y: valueBetween(from, to, segment / segments)
    }));
  });
}

/**
 * An editor for the shape of an LFO which changes the volume of a signal. The signal is displayed
 * behind the shape.
 */
export function LfoShapeEditor({ points, onChange, source, time, cycleLength, scale, gridStep, beatStep }: {
  /** The shape to edit. */
  points: ShapePoints,

  /** Invoked with the new shape when the user changes it. */
  onChange: (points: ShapePoints) => void,

  /** The node that outputs the signal, before its volume is changed. */
  source: tone.ToneAudioNode,

  /** Gets the time since the start of playback, in seconds. If `null`, nothing is playing. */
  time: () => number | null,

  /** The length of a single cycle, in seconds. */
  cycleLength: number,

  /** Gets how much the LFO affects the signal, from 0.0 to 1.0. */
  scale: () => number,

  /** The distance between grid lines, relative to the length of the cycle. If `null`, there is no grid. */
  gridStep: number | null,

  /** The length of a beat, relative to the length of the cycle. If `null`, beats aren't displayed. */
  beatStep: number | null
}) {
  const drag = useRef<Drag | null>(null);
  const hovered = useRef<Target | null>(null);
  const maintainWaveform = useCycleWaveform(source, cycleLength);

  function drawGrid(ctx: CanvasRenderingContext2D, { width, height }: Size) {
    function drawLines(step: number | null, color: string) {
      if (step == null || step * width < MIN_GRID_SPACING)
        return;

      for (const i of range(1, Math.ceil(1 / step) - 1)) {
        vLine(ctx, i * step * width, height, color);
      }
    }

    hLine(ctx, height / 2, width);
    drawLines(gridStep, VIZ_COLORS.grid);
    drawLines(beatStep, VIZ_COLORS.muted);
  }

  /** Fills the area below the volume that the signal ends up with. */
  function drawVolume(ctx: CanvasRenderingContext2D, curve: Point[], size: Size) {
    const amount = scale();
    const area = new Path2D();

    for (const { x, y } of curve) {
      const point = toPixels({ x, y: lerp(1, y, amount) }, size);
      area.lineTo(point.x, point.y);
    }

    area.lineTo(size.width, size.height);
    area.lineTo(0, size.height);

    ctx.fillStyle = VIZ_COLORS.primaryFaint;
    ctx.fill(area);
  }

  function drawTargets(ctx: CanvasRenderingContext2D, size: Size) {
    const { dots, handles } = getTargets(points, size);
    const active = drag.current?.target ?? hovered.current;

    for (const { target, center } of [...handles, ...dots]) {
      if (target.kind == active?.kind && target.idx == active.idx) {
        ctx.fillStyle = VIZ_COLORS.primarySoft;
        ctx.beginPath();
        ctx.arc(center.x, center.y, HIGHLIGHT_RADIUS, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    for (const { center } of handles) {
      ctx.fillStyle = VIZ_COLORS.background;
      ctx.strokeStyle = VIZ_COLORS.primary;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(center.x, center.y, HANDLE_RADIUS, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }

    for (const { center } of dots) {
      drawDot(ctx, center.x, center.y);
    }

    const point = active ? points[active.idx] : undefined;
    if (!active || !point)
      return;

    const label = active.kind == "TENSION"
      ? `tension ${Math.round(point.tension * 100)}%`
      : `${formatMilliseconds(point.x * cycleLength)}, ${Math.round(point.y * 100)}%`;

    // We keep the label on the opposite side of the target, so that it's always readable.
    const isOnLeft = point.x > 0.5;
    vizLabel(
      ctx,
      label,
      isOnLeft ? PADDING : size.width - PADDING,
      LABEL_MARGIN,
      isOnLeft ? "left" : "right",
      VIZ_COLORS.primary
    );
  }

  function draw(ctx: CanvasRenderingContext2D, width: number, height: number) {
    const size = { width: width - PADDING * 2, height: height - PADDING * 2 };
    const now = time();
    const waveform = maintainWaveform(now);
    const curve = traceShape(points, size.width);

    clearViz(ctx, width, height);
    ctx.save();
    ctx.translate(PADDING, PADDING);

    drawGrid(ctx, size);
    drawCycleWaveform(ctx, waveform, size.width, size.height);
    drawVolume(ctx, curve, size);

    if (now != null) {
      const phase = (now / cycleLength) % 1;
      vLine(ctx, phase * size.width, size.height, VIZ_COLORS.primary);
    }

    strokePoints(ctx, curve.map(point => toPixels(point, size)));
    drawTargets(ctx, size);
    ctx.restore();
  }

  /** Gets the position of the pointer, alongside the size of the area it's relative to. */
  function locate(ev: React.PointerEvent<HTMLDivElement>) {
    const canvas = ev.currentTarget.querySelector("canvas")!;
    const { x, y } = pointOnCanvas(ev, canvas);

    return {
      pointer: { x: x - PADDING, y: y - PADDING },
      size: {
        width: canvas.clientWidth - PADDING * 2,
        height: canvas.clientHeight - PADDING * 2
      }
    };
  }

  function findTarget(pointer: Point, size: Size) {
    const { dots, handles } = getTargets(points, size);

    function closest(targets: typeof dots): typeof dots[number] | undefined {
      const reachable = targets
        .filter(x => distanceSqr(x.center, pointer) <= sqr(GRAB_RADIUS))
        .sort((a, b) => distanceSqr(a.center, pointer) - distanceSqr(b.center, pointer));

      return reachable[0];
    }

    return closest(dots) ?? closest(handles);
  }

  function snap(x: number, ignoreGrid: boolean) {
    return clamp(gridStep == null || ignoreGrid ? x : Math.round(x / gridStep) * gridStep);
  }

  function getCursor(target: Target | null) {
    if (!target)
      return "crosshair";

    const isVertical = target.kind == "TENSION" || isEndpoint(points, target.idx);
    return isVertical ? "ns-resize" : "move";
  }

  function resetTarget({ kind, idx }: Target) {
    onChange(kind == "POINT" ? removePoint(points, idx) : setTension(points, idx, 0));
    hovered.current = null;
  }

  function handlePointerDown(ev: React.PointerEvent<HTMLDivElement>) {
    if (drag.current)
      return;

    const { pointer, size } = locate(ev);
    const found = findTarget(pointer, size);

    if (ev.button == 2 && found) {
      resetTarget(found.target);
    }

    if (ev.button != 0)
      return;

    ev.currentTarget.setPointerCapture(ev.pointerId);

    if (found) {
      const { target, center } = found;
      drag.current = {
        target,
        offset: { x: center.x - pointer.x, y: center.y - pointer.y }
      };

      return;
    }

    const added = addPoint(
      points,
      snap(pointer.x / size.width, ev.altKey),
      clamp(1 - pointer.y / size.height)
    );

    onChange(added.points);
    drag.current = {
      target: { kind: "POINT", idx: added.idx },
      offset: { x: 0, y: 0 }
    };
  }

  function handlePointerMove(ev: React.PointerEvent<HTMLDivElement>) {
    const { pointer, size } = locate(ev);

    if (!drag.current) {
      hovered.current = findTarget(pointer, size)?.target ?? null;
      ev.currentTarget.style.cursor = getCursor(hovered.current);
      return;
    }

    const { target: { kind, idx }, offset } = drag.current;
    const x = (pointer.x + offset.x) / size.width;
    const y = 1 - (pointer.y + offset.y) / size.height;

    if (kind == "TENSION") {
      onChange(setTension(points, idx, tensionThrough(points[idx].y, points[idx + 1].y, y)));
      return;
    }

    onChange(movePoint(points, idx, snap(x, ev.altKey), y));
  }

  function endDrag() {
    drag.current = null;
  }

  function handlePointerLeave() {
    hovered.current = null;
  }

  function handleContextMenu(ev: React.MouseEvent) {
    ev.preventDefault();
    ev.stopPropagation();
  }

  return (
    <div
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={endDrag}
      onLostPointerCapture={endDrag}
      onPointerLeave={handlePointerLeave}
      onContextMenu={handleContextMenu}
      className="nodrag nopan nokey flex touch-none cursor-crosshair"
      aria-label="LFO shape"
    >
      <VizCanvas draw={draw} height={EDITOR_HEIGHT} />
    </div>
  );
}
