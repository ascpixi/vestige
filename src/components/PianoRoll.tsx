import React, { useEffect, useRef } from "react";
import { RiExpandWidthLine, RiGridLine } from "@remixicon/react";

import { midiToName, SHARP_MIDI_NOTES } from "../audioUtil";
import { beatsToTicks, divisionTicks, MAX_PITCH, moveNotes, noteAt, noteEnd, Pattern, PatternNote, repeatNotes, resizeNotes, snapTicks, TICKS_PER_BEAT } from "../pianoRoll";
import { NOTE_DIVISIONS } from "../transport";
import { clamp, Point, range } from "../util";

import { EditableValue } from "./EditableValue";
import { clearViz, hLine, LABEL_MARGIN, VIZ_COLORS, VizCanvas, vLine } from "./viz/VizCanvas";

/** The width of the piano keys, in pixels. */
const KEYS_WIDTH = 64;

/** The width of the sharp (black) piano keys, in pixels. */
const SHARP_KEY_WIDTH = 36;

/** The height of the ruler above the notes, in pixels. */
const RULER_HEIGHT = 22;

/** The height of a single pitch, in pixels. */
const ROW_HEIGHT = 22;

/** The smallest height of the area with the notes and piano keys, in pixels. */
const MIN_HEIGHT = 420;

const BEATS_PER_BAR = 4;
const TICKS_PER_BAR = TICKS_PER_BEAT * BEATS_PER_BAR;

/** The largest amount of beats that are visible before the user zooms out. */
const MAX_INITIAL_BEATS = 8;

/** The amount of space after the end of the pattern that can be scrolled to, in ticks. */
const SCROLL_MARGIN = TICKS_PER_BAR;

/** The pitch that empty patterns are centered around (C4). */
const DEFAULT_PITCH = 60;

/** The zoom range, in pixels per beat. */
const MIN_ZOOM = 8;
const MAX_ZOOM = 480;

/** Determines how fast the piano roll zooms when scrolling. */
const ZOOM_FACTOR = 0.995;

/** Grid lines that would be closer to each other than this (in pixels) are not drawn. */
const MIN_LINE_DISTANCE = 6;

/** The distance from which the right edge of a note or pattern can be grabbed, in pixels. */
const EDGE_WIDTH = 8;

/** The width of the narrowest note that has enough room for its name, in pixels. */
const MIN_LABELED_WIDTH = 32;

const COLORS = {
  sharpRow: "#f0f0f0",
  sharpKey: "#404040",
  naturalKey: "#ffffff",
  outside: "rgba(0, 0, 0, 0.06)",
  noteLabel: "#404040",
  playedLabel: "#ffffff",
  selection: "#171717"
} as const;

/** Represents the part of the pattern that is currently visible. */
interface View {
  /** The position at the left edge of the grid, in ticks. */
  scrollTicks: number;

  /** The distance between the highest pitch and the top edge of the grid, in pixels. */
  scrollY: number;

  /** The width of a single beat, in pixels. */
  zoom: number;
}

/** Represents a point on the canvas, alongside the place in the pattern it corresponds to. */
interface RollPoint extends Point {
  ticks: number;
  pitch: number;
}

/** Continues a drag. `step` is the amount of ticks that changes should be aligned to. */
type DragHandler = (to: RollPoint, step: number) => void;

/** The notes that were last copied from any piano roll. */
let copiedNotes: PatternNote[] = [];

function isSharp(pitch: number) {
  return SHARP_MIDI_NOTES.includes(pitch % 12);
}

/** Gets the notes inside of the rectangle formed by the two given points. */
function notesBetween(notes: PatternNote[], from: RollPoint, to: RollPoint) {
  const start = Math.min(from.ticks, to.ticks);
  const end = Math.max(from.ticks, to.ticks);
  const lowest = Math.min(from.pitch, to.pitch);
  const highest = Math.max(from.pitch, to.pitch);

  return notes.filter(x =>
    x.start < end && noteEnd(x) > start &&
    x.pitch >= lowest && x.pitch <= highest
  );
}

/** Draws a label that is vertically centered around `y`. */
function drawLabel(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  align: CanvasTextAlign,
  color: string
) {
  ctx.font = "12px 'Fira Code', monospace";
  ctx.fillStyle = color;
  ctx.textAlign = align;
  ctx.textBaseline = "middle";
  ctx.fillText(text, x, y + 1);
}

/** The toolbar of a piano roll, with the options that affect how the pattern is edited. */
function PianoRollToolbar({ division, onDivisionChange, length, onLengthChange }: {
  division: string,
  onDivisionChange: (id: string) => void,
  length: number,
  onLengthChange: (ticks: number) => void
}) {
  // Two decimal places are enough to tell all note divisions apart.
  const beats = Math.round(length / TICKS_PER_BEAT * 100) / 100;

  return (
    <div className="flex items-center gap-4 h-9 px-3 shrink-0 bg-gray-100 border-b border-gray-200 text-gray-600">
      <label className="flex items-center gap-1.5" title="Grid">
        <RiGridLine className="w-4 h-4"/>

        <select
          value={division}
          onChange={ev => onDivisionChange(ev.target.value)}
          className="nodrag h-6 field-sizing-content rounded-sm bg-transparent hover:bg-gray-200 outline-none focus-visible:ring-2 focus-visible:ring-primary"
          aria-label="grid"
        >
          {
            NOTE_DIVISIONS
              .filter(x => x.beats <= BEATS_PER_BAR)
              .map(x => <option key={x.id} value={x.id}>{x.label}</option>)
          }
        </select>
      </label>

      <div className="flex items-center gap-1.5" title="Length of the pattern">
        <RiExpandWidthLine className="w-4 h-4"/>

        <EditableValue
          display={`${beats} ${beats == 1 ? "beat" : "beats"}`}
          editText={`${beats}`}
          onCommit={x => onLengthChange(beatsToTicks(x))}
          ariaLabel="length of the pattern, in beats"
        />
      </div>
    </div>
  );
}

/** An editor for patterns of notes. */
export function PianoRoll({
  pattern, division, onDivisionChange, position, playedPitches, onPreview, onLengthChange
}: {
  /** The pattern to edit. Its notes are replaced when the user edits them. */
  pattern: Pattern,

  /** The ID of the note division that notes are aligned to. */
  division: string,

  /** Invoked with the ID of the new division when the user selects it. */
  onDivisionChange: (id: string) => void,

  /** Gets the position that is currently being played, in ticks. If `null`, nothing is playing. */
  position: () => number | null,

  /** Gets the pitches that are currently being played. */
  playedPitches: () => number[],

  /** Invoked when the user starts listening to a pitch, and with `null` when they stop. */
  onPreview: (pitch: number | null) => void,

  /** Invoked with the new length of the pattern, in ticks, when the user changes it. */
  onLengthChange: (ticks: number) => void
}) {
  const step = divisionTicks(division);

  const containerRef = useRef<HTMLDivElement>(null);
  const view = useRef<View | null>(null);
  const selection = useRef<PatternNote[]>([]);
  const selectionBox = useRef<{ from: RollPoint, to: RollPoint } | null>(null);
  const hovered = useRef<RollPoint | null>(null);
  const continueDrag = useRef<DragHandler | null>(null);

  // Just like in FL Studio, new notes are as long as the last one the user has interacted with.
  const lastNoteLength = useRef<number | null>(null);

  function ticksToPixels(ticks: number) {
    return ticks / TICKS_PER_BEAT * view.current!.zoom;
  }

  function pixelsToTicks(pixels: number) {
    return pixels / view.current!.zoom * TICKS_PER_BEAT;
  }

  function ticksToX(ticks: number) {
    return KEYS_WIDTH + ticksToPixels(ticks - view.current!.scrollTicks);
  }

  function pitchToY(pitch: number) {
    return RULER_HEIGHT + (MAX_PITCH - pitch) * ROW_HEIGHT - view.current!.scrollY;
  }

  function locate(ev: MouseEvent | React.MouseEvent): RollPoint {
    const canvas = containerRef.current!.querySelector("canvas")!;
    const bounds = canvas.getBoundingClientRect();

    // The canvas might be scaled, as the user can zoom the entire graph.
    const scale = canvas.offsetWidth / bounds.width;
    const x = (ev.clientX - bounds.left) * scale - canvas.clientLeft;
    const y = (ev.clientY - bounds.top) * scale - canvas.clientTop;

    const { scrollTicks, scrollY } = view.current!;
    const row = Math.floor((y - RULER_HEIGHT + scrollY) / ROW_HEIGHT);

    return {
      x, y,
      ticks: Math.max(0, scrollTicks + pixelsToTicks(x - KEYS_WIDTH)),
      pitch: clamp(MAX_PITCH - row, 0, MAX_PITCH)
    };
  }

  function makeInitialView(width: number, height: number): View {
    const pitches = pattern.notes.map(x => x.pitch);
    const center = pitches.length == 0
      ? DEFAULT_PITCH
      : (Math.min(...pitches) + Math.max(...pitches)) / 2;

    const beats = pattern.length / TICKS_PER_BEAT;

    return {
      scrollTicks: 0,
      scrollY: (MAX_PITCH - center + 0.5) * ROW_HEIGHT - (height - RULER_HEIGHT) / 2,

      // The notes of long patterns would be too small if we'd fit all of them.
      zoom: (width - KEYS_WIDTH) / Math.min(beats, MAX_INITIAL_BEATS) * 0.95
    };
  }

  function limitView(width: number, height: number) {
    const { scrollTicks, scrollY, zoom } = view.current!;
    const visibleTicks = pixelsToTicks(width - KEYS_WIDTH);
    const maxScrollTicks = Math.max(0, pattern.length + SCROLL_MARGIN - visibleTicks);
    const maxScrollY = Math.max(0, (MAX_PITCH + 1) * ROW_HEIGHT - (height - RULER_HEIGHT));

    view.current = {
      scrollTicks: clamp(scrollTicks, 0, maxScrollTicks),
      scrollY: clamp(scrollY, 0, maxScrollY),
      zoom: clamp(zoom, MIN_ZOOM, MAX_ZOOM)
    };
  }

  function drawRows(ctx: CanvasRenderingContext2D, width: number, height: number) {
    for (const pitch of range(0, MAX_PITCH)) {
      const y = pitchToY(pitch);
      if (y + ROW_HEIGHT < RULER_HEIGHT || y > height)
        continue;

      if (isSharp(pitch)) {
        ctx.fillStyle = COLORS.sharpRow;
        ctx.fillRect(KEYS_WIDTH, y, width - KEYS_WIDTH, ROW_HEIGHT);
      }

      const isOctaveStart = pitch % 12 == 0;
      hLine(ctx, y + ROW_HEIGHT, width, isOctaveStart ? VIZ_COLORS.muted : VIZ_COLORS.grid);
    }
  }

  function drawColumns(
    ctx: CanvasRenderingContext2D,
    width: number,
    height: number,
    distance: number,
    color: string
  ) {
    if (ticksToPixels(distance) < MIN_LINE_DISTANCE)
      return;

    const first = Math.floor(view.current!.scrollTicks / distance) * distance;
    for (let ticks = first; ticksToX(ticks) < width; ticks += distance) {
      vLine(ctx, ticksToX(ticks), height, color);
    }
  }

  function drawNote(ctx: CanvasRenderingContext2D, note: PatternNote, playing: boolean) {
    const x = ticksToX(note.start) + 1;
    const y = pitchToY(note.pitch) + 1;
    const noteWidth = Math.max(2, ticksToPixels(note.length) - 1);
    const noteHeight = ROW_HEIGHT - 1;

    ctx.beginPath();
    ctx.roundRect(x, y, noteWidth, noteHeight, 2);

    // Most note colors are translucent, and we don't want the grid to be visible through them.
    ctx.fillStyle = VIZ_COLORS.background;
    ctx.fill();

    if (playing) {
      ctx.fillStyle = VIZ_COLORS.primary;
    }
    else if (note.start >= pattern.length) {
      ctx.fillStyle = VIZ_COLORS.primaryFaint;
    }
    else {
      ctx.fillStyle = VIZ_COLORS.primarySoft;
    }

    ctx.fill();

    ctx.lineWidth = 1;
    ctx.strokeStyle = selection.current.includes(note) ? COLORS.selection : VIZ_COLORS.primarySoft;
    ctx.stroke();

    if (noteWidth >= MIN_LABELED_WIDTH) {
      drawLabel(
        ctx,
        midiToName(note.pitch),
        x + LABEL_MARGIN,
        y + noteHeight / 2,
        "left",
        playing ? COLORS.playedLabel : COLORS.noteLabel
      );
    }
  }

  function getKeyLabelColor(pitch: number, isPlayed: boolean) {
    if (isPlayed)
      return COLORS.playedLabel;

    // We make every C stand out, so that octaves are easy to find.
    return pitch % 12 == 0 ? COLORS.noteLabel : VIZ_COLORS.label;
  }

  function drawKeys(ctx: CanvasRenderingContext2D, height: number) {
    const played = playedPitches();

    ctx.fillStyle = COLORS.naturalKey;
    ctx.fillRect(0, 0, KEYS_WIDTH, height);

    for (const pitch of range(0, MAX_PITCH)) {
      const y = pitchToY(pitch);
      if (y + ROW_HEIGHT < RULER_HEIGHT || y > height)
        continue;

      const isPlayed = played.includes(pitch);

      if (isSharp(pitch)) {
        // Natural keys meet in the middle of the sharp key between them.
        hLine(ctx, y + ROW_HEIGHT / 2, KEYS_WIDTH, VIZ_COLORS.muted);

        ctx.fillStyle = isPlayed ? VIZ_COLORS.primary : COLORS.sharpKey;
        ctx.fillRect(0, y, SHARP_KEY_WIDTH, ROW_HEIGHT);
        continue;
      }

      if (isPlayed) {
        ctx.fillStyle = VIZ_COLORS.primary;
        ctx.fillRect(0, y, KEYS_WIDTH, ROW_HEIGHT);
      }

      if (!isSharp(pitch + 11)) {
        hLine(ctx, y + ROW_HEIGHT, KEYS_WIDTH, VIZ_COLORS.muted);
      }

      drawLabel(
        ctx,
        midiToName(pitch),
        KEYS_WIDTH - LABEL_MARGIN,
        y + ROW_HEIGHT / 2,
        "right",
        getKeyLabelColor(pitch, isPlayed)
      );
    }

    vLine(ctx, KEYS_WIDTH, height, VIZ_COLORS.label);
  }

  function drawRuler(ctx: CanvasRenderingContext2D, width: number) {
    ctx.fillStyle = VIZ_COLORS.background;
    ctx.fillRect(0, 0, width, RULER_HEIGHT);

    // When zoomed out, we only label every 2nd, 4th, 8th (and so on) bar.
    let distance = TICKS_PER_BAR;
    while (ticksToPixels(distance) < MIN_LABELED_WIDTH) {
      distance *= 2;
    }

    const first = Math.floor(view.current!.scrollTicks / distance) * distance;
    for (let ticks = first; ticksToX(ticks) < width; ticks += distance) {
      drawLabel(
        ctx,
        `${ticks / TICKS_PER_BAR + 1}`,
        ticksToX(ticks) + LABEL_MARGIN,
        RULER_HEIGHT / 2,
        "left",
        VIZ_COLORS.label
      );
    }

    const endX = ticksToX(pattern.length);
    ctx.fillStyle = VIZ_COLORS.primary;
    ctx.beginPath();
    ctx.moveTo(endX - EDGE_WIDTH, 4);
    ctx.lineTo(endX + EDGE_WIDTH, 4);
    ctx.lineTo(endX, RULER_HEIGHT);
    ctx.fill();

    hLine(ctx, RULER_HEIGHT - 1, width, VIZ_COLORS.label);
  }

  function drawSelectionBox(ctx: CanvasRenderingContext2D) {
    if (!selectionBox.current)
      return;

    const { from, to } = selectionBox.current;
    const x = ticksToX(from.ticks);
    const y = Math.min(from.y, to.y);
    const boxWidth = ticksToX(to.ticks) - x;
    const boxHeight = Math.abs(to.y - from.y);

    ctx.fillStyle = VIZ_COLORS.primaryFaint;
    ctx.fillRect(x, y, boxWidth, boxHeight);
    ctx.strokeStyle = VIZ_COLORS.primary;
    ctx.strokeRect(x, y, boxWidth, boxHeight);
  }

  function draw(ctx: CanvasRenderingContext2D, width: number, height: number) {
    // We don't have any room when the node is collapsed.
    if (width <= KEYS_WIDTH || height <= RULER_HEIGHT)
      return;

    view.current ??= makeInitialView(width, height);
    limitView(width, height);
    clearViz(ctx, width, height);

    drawRows(ctx, width, height);
    drawColumns(ctx, width, height, step, VIZ_COLORS.grid);
    drawColumns(ctx, width, height, TICKS_PER_BEAT, VIZ_COLORS.muted);
    drawColumns(ctx, width, height, TICKS_PER_BAR, VIZ_COLORS.label);

    const playhead = position();
    for (const note of pattern.notes) {
      const isPlaying = playhead != null && playhead >= note.start && playhead < noteEnd(note);
      drawNote(ctx, note, isPlaying);
    }

    const endX = Math.max(KEYS_WIDTH, ticksToX(pattern.length));
    ctx.fillStyle = COLORS.outside;
    ctx.fillRect(endX, 0, Math.max(0, width - endX), height);
    vLine(ctx, ticksToX(pattern.length), height, VIZ_COLORS.primary);

    drawSelectionBox(ctx);

    if (playhead != null) {
      vLine(ctx, ticksToX(playhead), height, COLORS.selection);
    }

    drawRuler(ctx, width);
    drawKeys(ctx, height);

    // The keys can be scrolled, so we have to cover the ones that end up in the corner.
    ctx.fillStyle = VIZ_COLORS.background;
    ctx.fillRect(0, 0, KEYS_WIDTH, RULER_HEIGHT);
  }

  /** Replaces the selected notes with their changed versions. */
  function replaceSelected(changed: PatternNote[]) {
    const others = pattern.notes.filter(x => !selection.current.includes(x));
    pattern.notes = [...others, ...changed];
    selection.current = changed;
  }

  function addNotes(notes: PatternNote[]) {
    pattern.notes = [...pattern.notes, ...notes];
    selection.current = notes;
  }

  function moveSelected(ticks: number, semitones: number) {
    if (selection.current.length != 0) {
      replaceSelected(moveNotes(selection.current, ticks, semitones, step, pattern.length));
    }
  }

  function isOnEdge(note: PatternNote, point: RollPoint) {
    // Short notes still need some room to be moved around.
    const edgeWidth = Math.min(EDGE_WIDTH, ticksToPixels(note.length) / 3);
    return ticksToX(noteEnd(note)) - point.x <= edgeWidth;
  }

  function isOnEndMarker(point: RollPoint) {
    return Math.abs(ticksToX(pattern.length) - point.x) <= EDGE_WIDTH;
  }

  function beginMove(from: RollPoint, grabbedPitch: number): DragHandler {
    const originals = selection.current;
    onPreview(grabbedPitch);

    return (to, dragStep) => {
      const ticks = snapTicks(to.ticks - from.ticks, dragStep);
      const semitones = to.pitch - from.pitch;

      replaceSelected(moveNotes(originals, ticks, semitones, dragStep, pattern.length));
      onPreview(clamp(grabbedPitch + semitones, 0, MAX_PITCH));
    };
  }

  function beginResize(from: RollPoint, grabbed: PatternNote): DragHandler {
    const originals = selection.current;
    const grabbedIdx = originals.indexOf(grabbed);

    return (to, dragStep) => {
      const ticks = snapTicks(to.ticks - from.ticks, dragStep);
      const resized = resizeNotes(originals, ticks, dragStep);

      replaceSelected(resized);
      lastNoteLength.current = resized[grabbedIdx].length;
    };
  }

  function beginErase(from: RollPoint): DragHandler {
    function erase(at: RollPoint) {
      const note = noteAt(pattern.notes, at.ticks, at.pitch);
      pattern.notes = pattern.notes.filter(x => x != note);
      selection.current = selection.current.filter(x => x != note);
    }

    erase(from);
    return erase;
  }

  function beginSelect(from: RollPoint, previous: PatternNote[]): DragHandler {
    selection.current = previous;

    return to => {
      const added = notesBetween(pattern.notes, from, to).filter(x => !previous.includes(x));
      selection.current = [...previous, ...added];
      selectionBox.current = { from, to };
    };
  }

  function beginRulerDrag(from: RollPoint): DragHandler {
    if (isOnEndMarker(from))
      return (to, dragStep) => onLengthChange(Math.max(dragStep, snapTicks(to.ticks, dragStep)));

    const { scrollTicks } = view.current!;
    return to => view.current!.scrollTicks = scrollTicks - pixelsToTicks(to.x - from.x);
  }

  function beginKeyPress(from: RollPoint): DragHandler {
    onPreview(from.pitch);
    return to => onPreview(to.pitch);
  }

  function beginDraw(ev: React.PointerEvent, from: RollPoint): DragHandler | null {
    const cellSize = ev.altKey ? 1 : step;
    const start = Math.floor(from.ticks / cellSize) * cellSize;

    if (start >= pattern.length) {
      selection.current = [];
      return null;
    }

    const note: PatternNote = {
      pitch: from.pitch,
      start,
      length: ev.shiftKey ? step : lastNoteLength.current ?? step
    };

    addNotes([note]);
    return ev.shiftKey ? beginResize(from, note) : beginMove(from, note.pitch);
  }

  function beginDrag(ev: React.PointerEvent, from: RollPoint): DragHandler | null {
    const isErasing = ev.button == 2;
    if (!isErasing && ev.button != 0)
      return null;

    if (from.y < RULER_HEIGHT)
      return isErasing ? null : beginRulerDrag(from);

    if (from.x < KEYS_WIDTH)
      return isErasing ? null : beginKeyPress(from);

    if (isErasing)
      return beginErase(from);

    if (ev.ctrlKey || ev.metaKey)
      return beginSelect(from, ev.shiftKey ? selection.current : []);

    const note = noteAt(pattern.notes, from.ticks, from.pitch);
    if (!note)
      return beginDraw(ev, from);

    lastNoteLength.current = note.length;

    if (!selection.current.includes(note)) {
      selection.current = [note];
    }

    if (isOnEdge(note, from))
      return beginResize(from, note);

    if (ev.shiftKey) {
      addNotes(selection.current.map(x => ({ ...x })));
    }

    return beginMove(from, note.pitch);
  }

  function getCursor(point: RollPoint) {
    if (point.y < RULER_HEIGHT)
      return isOnEndMarker(point) ? "ew-resize" : "grab";

    if (point.x < KEYS_WIDTH)
      return "pointer";

    const note = noteAt(pattern.notes, point.ticks, point.pitch);
    if (!note)
      return "crosshair";

    return isOnEdge(note, point) ? "ew-resize" : "move";
  }

  function handlePointerDown(ev: React.PointerEvent<HTMLDivElement>) {
    if (!view.current || continueDrag.current)
      return;

    continueDrag.current = beginDrag(ev, locate(ev));

    if (continueDrag.current) {
      ev.currentTarget.setPointerCapture(ev.pointerId);
    }
  }

  function handlePointerMove(ev: React.PointerEvent<HTMLDivElement>) {
    if (!view.current)
      return;

    const point = locate(ev);
    hovered.current = point;

    if (continueDrag.current) {
      continueDrag.current(point, ev.altKey ? 1 : step);
    }
    else {
      ev.currentTarget.style.cursor = getCursor(point);
    }
  }

  function handlePointerLeave() {
    hovered.current = null;
  }

  function endDrag() {
    continueDrag.current = null;
    selectionBox.current = null;
    onPreview(null);
  }

  function handleContextMenu(ev: React.MouseEvent) {
    ev.preventDefault();
    ev.stopPropagation();
  }

  function deleteSelected() {
    replaceSelected([]);
  }

  function copySelected() {
    if (selection.current.length != 0) {
      copiedNotes = selection.current;
    }
  }

  function cutSelected() {
    copySelected();
    deleteSelected();
  }

  function paste() {
    if (copiedNotes.length == 0)
      return;

    // We paste at the mouse cursor, just like we do with nodes.
    const firstStart = Math.min(...copiedNotes.map(x => x.start));
    const start = hovered.current
      ? Math.floor(hovered.current.ticks / step) * step
      : firstStart;

    const pasted = copiedNotes
      .map(x => ({ ...x, start: x.start - firstStart + start }))
      .filter(x => x.start < pattern.length);

    addNotes(pasted);
  }

  function repeatSelected() {
    if (selection.current.length == 0)
      return;

    const repeated = repeatNotes(selection.current, step, pattern.length);
    if (repeated.length != 0) {
      addNotes(repeated);
    }
  }

  function selectAll() {
    selection.current = pattern.notes;
  }

  function handleKeyDown(ev: React.KeyboardEvent) {
    const isModifierHeld = ev.ctrlKey || ev.metaKey;

    const modifierActions: Record<string, () => void> = {
      "a": selectAll,
      "b": repeatSelected,
      "c": copySelected,
      "d": repeatSelected,
      "v": paste,
      "x": cutSelected,
      "arrowup": () => moveSelected(0, 12),
      "arrowdown": () => moveSelected(0, -12)
    };

    const actions: Record<string, () => void> = {
      "delete": deleteSelected,
      "backspace": deleteSelected,
      "arrowup": () => moveSelected(0, 1),
      "arrowdown": () => moveSelected(0, -1),
      "arrowleft": () => moveSelected(-step, 0),
      "arrowright": () => moveSelected(step, 0)
    };

    const key = ev.key.toLowerCase();
    const action = isModifierHeld ? modifierActions[key] : actions[key];
    if (!action)
      return;

    // These shortcuts would affect the entire node otherwise. We also ignore them during drags, as
    // those hold onto the notes they've started with.
    ev.preventDefault();
    ev.stopPropagation();

    if (!continueDrag.current) {
      action();
    }
  }

  useEffect(() => {
    function handleWheel(ev: WheelEvent) {
      if (!view.current)
        return;

      ev.preventDefault();

      if (!ev.ctrlKey && !ev.metaKey) {
        view.current.scrollTicks += pixelsToTicks(ev.deltaX);
        view.current.scrollY += ev.deltaY;
        return;
      }

      // We keep the position below the cursor in place.
      const { x, ticks } = locate(ev);
      const zoom = view.current.zoom * Math.pow(ZOOM_FACTOR, ev.deltaY);

      view.current.zoom = clamp(zoom, MIN_ZOOM, MAX_ZOOM);
      view.current.scrollTicks = ticks - pixelsToTicks(x - KEYS_WIDTH);
    }

    // React registers wheel listeners as passive ones, which can't prevent the page from zooming.
    const container = containerRef.current!;
    container.addEventListener("wheel", handleWheel, { passive: false });
    return () => container.removeEventListener("wheel", handleWheel);
  }, []);

  return (
    <div className="flex-1 min-h-0 flex flex-col rounded-md overflow-hidden border border-gray-200 has-focus-visible:border-primary">
      <PianoRollToolbar
        division={division} onDivisionChange={onDivisionChange}
        length={pattern.length} onLengthChange={onLengthChange}
      />

      <div
        ref={containerRef}
        tabIndex={0}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerLeave={handlePointerLeave}
        onPointerUp={endDrag}
        onLostPointerCapture={endDrag}
        onContextMenu={handleContextMenu}
        onKeyDown={handleKeyDown}
        style={{ minHeight: MIN_HEIGHT }}
        className="nodrag nopan nowheel nokey flex-1 flex flex-col touch-none outline-none"
        aria-label="piano roll"
      >
        <VizCanvas draw={draw} className="basis-0! border-0! rounded-none!" />
      </div>
    </div>
  );
}
