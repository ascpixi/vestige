import { Arpeggio, arpNotesOfStep, arpPitchRange } from "../arpeggio";
import { isSharp, midiToName } from "../audioUtil";
import { range } from "../util";

import { clearViz, drawBlock, hLine, LABEL_HEIGHT, LABEL_MARGIN, VIZ_COLORS, VizCanvas, vizLabel, vLine } from "./viz/VizCanvas";

/** The amount of already played steps displayed by the piano roll. */
const PAST_STEPS = 4;

/** The amount of upcoming steps displayed by the piano roll. */
const FUTURE_STEPS = 12;

/** The width of the part of the piano roll with note names, in pixels. */
const GUTTER_WIDTH = 34;

/** The height of the piano roll, in pixels. */
const ROLL_HEIGHT = 168;

/** The smallest height of a note, in pixels. */
const MIN_NOTE_HEIGHT = 5;

/** The amount of steps before the visible ones that might have notes which are still playing. */
const SUSTAINED_STEPS = 3;

/**
 * Gets the color of a note that plays from `start` to `end`, with `now` being the
 * current time.
 */
function noteColor(start: number, end: number, now: number) {
  if (end <= now)
    return VIZ_COLORS.primarySoft;

  if (start > now)
    return VIZ_COLORS.primaryFaint;

  return VIZ_COLORS.primary;
}

/**
 * Displays the recent and upcoming notes of an arpeggio. Each row represents a single semitone.
 */
export function ArpeggioRoll({ arp, chord, position }: {
  /** The arpeggio to display. */
  arp: Arpeggio,

  /** Gets the sorted MIDI pitches of the chord that is being arpeggiated. */
  chord: () => number[],

  /** Gets the time since the start of playback, in steps. */
  position: () => number
}) {
  function draw(ctx: CanvasRenderingContext2D, width: number, height: number) {
    clearViz(ctx, width, height);

    const pitches = chord();
    if (pitches.length == 0) {
      vizLabel(
        ctx,
        "no input",
        width / 2,
        (height - LABEL_HEIGHT) / 2,
        "center"
      );

      return;
    }

    const now = position();
    const { low, high } = arpPitchRange(arp, pitches, Math.floor(now));
    const rowHeight = height / (high - low + 1);

    const start = now - PAST_STEPS;
    const stepWidth = (width - GUTTER_WIDTH) / (PAST_STEPS + FUTURE_STEPS);
    const stepToX = (step: number) => GUTTER_WIDTH + (step - start) * stepWidth;
    const pitchToY = (pitch: number) => (high - pitch) * rowHeight;

    for (const pitch of range(low, high)) {
      if (isSharp(pitch)) {
        ctx.fillStyle = VIZ_COLORS.sharpRow;
        ctx.fillRect(GUTTER_WIDTH, pitchToY(pitch), width - GUTTER_WIDTH, rowHeight);
      }

      if (pitch % 12 == 0) {
        hLine(ctx, pitchToY(pitch) + rowHeight, width, VIZ_COLORS.muted);
      }
    }

    drawNoteNames(ctx, pitches, low, high, rowHeight);
    vLine(ctx, GUTTER_WIDTH, height, VIZ_COLORS.muted);

    const firstStep = Math.floor(start) - SUSTAINED_STEPS;
    const lastStep = Math.floor(now) + FUTURE_STEPS;
    const noteHeight = Math.max(rowHeight, MIN_NOTE_HEIGHT);
    const notes = range(firstStep, lastStep).flatMap(x => arpNotesOfStep(arp, pitches, x));

    for (const note of notes) {
      const left = Math.max(GUTTER_WIDTH, stepToX(note.start));
      const right = Math.min(width, stepToX(note.end));
      if (right <= left)
        continue;

      const color = noteColor(note.start, note.end, now);
      const y = pitchToY(note.pitch) + (rowHeight - noteHeight) / 2;
      drawBlock(ctx, left, y, right - left, noteHeight, color);
    }

    vLine(ctx, stepToX(now), height, VIZ_COLORS.primary);
  }

  /** Labels the notes of the chord, and the start of each octave if there's enough room. */
  function drawNoteNames(
    ctx: CanvasRenderingContext2D,
    pitches: number[],
    low: number,
    high: number,
    rowHeight: number
  ) {
    const octaveStarts = range(low, high).filter(x => x % 12 == 0);
    const labeled: number[] = [];

    for (const pitch of [...pitches, ...octaveStarts]) {
      const isVisible = pitch >= low && pitch <= high;
      if (!isVisible || labeled.some(x => Math.abs(x - pitch) * rowHeight < LABEL_HEIGHT))
        continue;

      const y = (high - pitch + 0.5) * rowHeight - LABEL_HEIGHT / 2 + 1;
      vizLabel(ctx, midiToName(pitch), LABEL_MARGIN, y);
      labeled.push(pitch);
    }
  }

  return <VizCanvas draw={draw} height={ROLL_HEIGHT} />;
}
