import React, { useRef, useState } from "react";
import { RiArrowLeftSLine, RiArrowRightSLine, RiEraserLine } from "@remixicon/react";

import { Arpeggio, ARP_LANE_IDS, ARP_LANES, ArpLaneDescriptor, ArpLaneId, ArpLanes, arpNotePitch, ArpSteps, arpStepsAround, CUSTOM_PRESET, MAX_ARP_STEPS, resizeLoop, rotateLoop, STEPS_PER_BEAT } from "../arpeggio";
import { midiToName } from "../audioUtil";
import { MAX_PITCH } from "../pianoRoll";
import { clamp, includeUnique, lerp, range } from "../util";

import { EditableValue } from "./EditableValue";
import { clearViz, drawBlock, DrawFunction, hLine, LABEL_HEIGHT, LABEL_MARGIN, pointOnCanvas, VIZ_COLORS, VizCanvas, vizLabel, vLine } from "./viz/VizCanvas";

/** The size of the chord that presets are displayed for when there is no input. */
const DEFAULT_CHORD_SIZE = 3;

/** The smallest amount of notes that can be picked for each step. */
const MIN_ROWS = 8;

/** The width of the part of the editor with labels, in pixels. */
const GUTTER_WIDTH = 34;

const GRID_HEIGHT = 168;
const LANE_HEIGHT = 80;

/** The smallest height of a row that has enough room for a label, in pixels. */
const MIN_LABELED_HEIGHT = 10;

/** The width of the narrowest column that has enough room for a value, in pixels. */
const MIN_LABELED_WIDTH = 26;

const VALUE_COLOR = "#404040";

/** Represents a place on a `StepCanvas`. */
interface StepPoint {
  step: number;

  /** The distance from the bottom edge, in the range of 0.0 to 1.0. */
  level: number;
}

/** Represents a single continuous movement of the pointer, made while holding down a button. */
interface Stroke {
  /** Changes the step at the given place. */
  draw: (at: StepPoint) => void;

  /** Invoked when the user releases the button. */
  end?: () => void;
}

/** Replaces a single element, without affecting the original array. */
function withStep<T>(values: T[], step: number, value: T) {
  return values.map((x, i) => i == step ? value : x);
}

/** Draws lines between all steps, and highlights the step that is currently playing. */
function drawSteps(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  stepCount: number,
  playedStep: number | null
) {
  const stepWidth = (width - GUTTER_WIDTH) / stepCount;

  if (playedStep != null) {
    ctx.fillStyle = VIZ_COLORS.primaryFaint;
    ctx.fillRect(GUTTER_WIDTH + playedStep * stepWidth, 0, stepWidth, height);
  }

  for (const step of range(stepCount)) {
    const color = step % STEPS_PER_BEAT == 0 ? VIZ_COLORS.muted : VIZ_COLORS.grid;
    vLine(ctx, GUTTER_WIDTH + step * stepWidth, height, color);
  }
}

/** A canvas divided into steps, which the user can draw on. */
function StepCanvas({ height, draw, stepCount, beginStroke, ariaLabel }: {
  height: number,
  draw: DrawFunction,

  /** Gets the amount of steps that are currently displayed. */
  stepCount: () => number,

  /** Invoked when the user starts drawing. */
  beginStroke: (ev: React.PointerEvent, from: StepPoint) => Stroke,

  ariaLabel: string
}) {
  const stroke = useRef<Stroke | null>(null);
  const lastPoint = useRef<StepPoint>({ step: 0, level: 0 });

  function locate(ev: React.PointerEvent<HTMLDivElement>): StepPoint {
    const canvas = ev.currentTarget.querySelector("canvas")!;
    const { x, y } = pointOnCanvas(ev, canvas);
    const column = (x - GUTTER_WIDTH) / (canvas.clientWidth - GUTTER_WIDTH) * stepCount();

    return {
      step: clamp(Math.floor(column), 0, stepCount() - 1),
      level: clamp(1 - y / canvas.clientHeight)
    };
  }

  function handlePointerDown(ev: React.PointerEvent<HTMLDivElement>) {
    const isDrawing = ev.button == 0 || ev.button == 2;
    if (!isDrawing || stroke.current)
      return;

    const point = locate(ev);
    stroke.current = beginStroke(ev, point);
    stroke.current.draw(point);
    lastPoint.current = point;
    ev.currentTarget.setPointerCapture(ev.pointerId);
  }

  function handlePointerMove(ev: React.PointerEvent<HTMLDivElement>) {
    if (!stroke.current)
      return;

    const last = lastPoint.current;
    const point = locate(ev);
    const distance = Math.abs(point.step - last.step);
    const direction = Math.sign(point.step - last.step);

    // Fast movements can skip over steps, so we fill in the ones in between.
    for (const i of range(1, distance - 1)) {
      stroke.current.draw({
        step: last.step + i * direction,
        level: lerp(last.level, point.level, i / distance)
      });
    }

    stroke.current.draw(point);
    lastPoint.current = point;
  }

  function endStroke() {
    stroke.current?.end?.();
    stroke.current = null;
  }

  function handleContextMenu(ev: React.MouseEvent) {
    ev.preventDefault();
    ev.stopPropagation();
  }

  return (
    <div
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={endStroke}
      onLostPointerCapture={endStroke}
      onContextMenu={handleContextMenu}
      className="nodrag nopan nokey flex touch-none cursor-crosshair"
      aria-label={ariaLabel}
    >
      <VizCanvas draw={draw} height={height} />
    </div>
  );
}

function ToolButton({ title, onClick, children }: React.PropsWithChildren<{
  title: string,
  onClick: () => void
}>) {
  return (
    <button
      onClick={onClick}
      className="nodrag p-0.5 rounded-sm text-gray-500 hover:text-gray-900 hover:bg-gray-100 transition-colors cursor-pointer"
      title={title}
      aria-label={title}
    >
      {children}
    </button>
  );
}

/** Tools that affect all steps of a looping array. */
function LoopTools<T>({ values, neutral, onChange, name }: {
  /** Gets the current value of each step. */
  values: () => T[],

  /** The value that steps are reset to. */
  neutral: T,

  /** Invoked with the new values of all steps. */
  onChange: (values: T[]) => void,

  /** The name of what is being edited, for use by assistive technologies. */
  name: string
}) {
  const length = values().length;

  function handleLengthChange(newLength: number) {
    onChange(resizeLoop(values(), clamp(Math.round(newLength), 1, MAX_ARP_STEPS)));
  }

  return (
    <div className="flex items-center gap-1">
      <ToolButton title="Move left by a step" onClick={() => onChange(rotateLoop(values(), -1))}>
        <RiArrowLeftSLine className="w-4 h-4"/>
      </ToolButton>

      <ToolButton title="Move right by a step" onClick={() => onChange(rotateLoop(values(), 1))}>
        <RiArrowRightSLine className="w-4 h-4"/>
      </ToolButton>

      <ToolButton title="Clear" onClick={() => onChange(values().map(() => neutral))}>
        <RiEraserLine className="w-4 h-4"/>
      </ToolButton>

      <div className="ml-1 min-w-14 text-right">
        <EditableValue
          display={`${length} ${length == 1 ? "step" : "steps"}`}
          editText={`${length}`}
          onCommit={handleLengthChange}
          ariaLabel={`length of the ${name}, in steps`}
        />
      </div>
    </div>
  );
}

/** An editor for the notes played by each step of an arpeggio. */
export function ArpeggioStepEditor({ arp, chord, position, onChange, children }: React.PropsWithChildren<{
  /** The arpeggio to edit. */
  arp: Arpeggio,

  /** Gets the sorted MIDI pitches of the last chord. If empty, there was no input yet. */
  chord: () => number[],

  /** Gets the time since the start of playback, in steps. If `null`, nothing is playing. */
  position: () => number | null,

  /** Invoked with the new steps when the user changes them. */
  onChange: (steps: ArpSteps) => void
}>) {
  function getChordSize() {
    return chord().length || DEFAULT_CHORD_SIZE;
  }

  function getCurrent() {
    return arpStepsAround(arp, getChordSize(), Math.floor(position() ?? 0));
  }

  function getSteps() {
    return getCurrent().steps;
  }

  function getRowCount() {
    const presetRows = arp.preset == CUSTOM_PRESET ? 0 : getChordSize() * arp.octaves;
    const highest = Math.max(0, ...getSteps().flat());
    return Math.max(MIN_ROWS, presetRows, highest + 1);
  }

  function getRowName(row: number) {
    const pitches = chord();
    if (pitches.length == 0)
      return `${row + 1}`;

    const pitch = arpNotePitch(pitches, row);
    return pitch <= MAX_PITCH ? midiToName(pitch) : "-";
  }

  function draw(ctx: CanvasRenderingContext2D, width: number, height: number) {
    clearViz(ctx, width, height);

    const { steps, start } = getCurrent();
    const now = position();
    const playedStep = now == null ? null : Math.floor(now) - start;

    const chordSize = getChordSize();
    const rowCount = getRowCount();
    const rowHeight = height / rowCount;
    const stepWidth = (width - GUTTER_WIDTH) / steps.length;
    const rowToY = (row: number) => height - (row + 1) * rowHeight;

    for (const row of range(rowCount)) {
      // The chord starts over (an octave higher) every "chordSize" rows.
      const isOctaveStart = row % chordSize == 0;
      if (row != 0) {
        const color = isOctaveStart ? VIZ_COLORS.muted : VIZ_COLORS.grid;
        hLine(ctx, rowToY(row) + rowHeight, width, color);
      }

      if (rowHeight >= MIN_LABELED_HEIGHT) {
        const labelY = rowToY(row) + (rowHeight - LABEL_HEIGHT) / 2 + 1;
        vizLabel(ctx, getRowName(row), LABEL_MARGIN, labelY);
      }
    }

    drawSteps(ctx, width, height, steps.length, playedStep);

    steps.forEach((notes, step) => {
      const color = step == playedStep ? VIZ_COLORS.primary : VIZ_COLORS.primarySoft;

      for (const note of notes) {
        const x = GUTTER_WIDTH + step * stepWidth;
        drawBlock(ctx, x, rowToY(note), stepWidth, rowHeight, color);
      }
    });
  }

  function levelToRow(level: number) {
    const rowCount = getRowCount();
    return clamp(Math.floor(level * rowCount), 0, rowCount - 1);
  }

  function changeStep(step: number, change: (notes: number[]) => number[]) {
    const steps = getSteps();
    if (step < steps.length) {
      onChange(withStep(steps, step, change(steps[step])));
    }
  }

  function beginStroke(ev: React.PointerEvent, from: StepPoint): Stroke {
    if (ev.button == 2)
      return { draw: at => changeStep(at.step, () => []) };

    const isAdding = ev.shiftKey;

    function drawNote(at: StepPoint) {
      const row = levelToRow(at.level);
      changeStep(at.step, notes => isAdding ? includeUnique(notes, row) : [row]);
    }

    const fromRow = levelToRow(from.level);
    if (!getSteps()[from.step].includes(fromRow))
      return { draw: drawNote };

    // There already is a note here. We only remove it if the user doesn't move the pointer
    // anywhere else, as they might also want to draw a line that starts from it.
    let hasMoved = false;

    return {
      draw(at) {
        hasMoved ||= at.step != from.step || levelToRow(at.level) != fromRow;
        if (hasMoved) {
          drawNote(at);
        }
      },

      end() {
        if (!hasMoved) {
          changeStep(from.step, notes => notes.filter(x => x != fromRow));
        }
      }
    };
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex justify-between items-center gap-4">
        {children}
        <LoopTools values={getSteps} neutral={[]} onChange={onChange} name="pattern" />
      </div>

      <StepCanvas
        height={GRID_HEIGHT}
        draw={draw}
        stepCount={() => getSteps().length}
        beginStroke={beginStroke}
        ariaLabel="arpeggio pattern"
      />
    </div>
  );
}

/** Gets the value at the bottom edge of the given lane. */
function laneBase(lane: ArpLaneDescriptor) {
  return Math.min(0, lane.min);
}

function laneLevel(lane: ArpLaneDescriptor, value: number) {
  const base = laneBase(lane);
  return (value - base) / (lane.max - base);
}

function laneValue(lane: ArpLaneDescriptor, level: number) {
  const value = lerp(laneBase(lane), lane.max, level);
  const snapped = Math.round(value / lane.step) * lane.step;

  // We get rid of floating-point errors, as they'd make projects larger.
  return clamp(Math.round(snapped * 100) / 100, lane.min, lane.max);
}

/** An editor for the lanes of an arpeggio. Only one of the lanes is displayed at once. */
export function ArpeggioLaneEditor({ arp, position, onChange }: {
  /** The arpeggio to edit the lanes of. */
  arp: Arpeggio,

  /** Gets the time since the start of playback, in steps. If `null`, nothing is playing. */
  position: () => number | null,

  /** Invoked with the new values of all lanes when the user changes any of them. */
  onChange: (lanes: ArpLanes) => void
}) {
  const [laneId, setLaneId] = useState<ArpLaneId>("octave");
  const lane = ARP_LANES[laneId];

  function getValues() {
    return arp.lanes[laneId];
  }

  function changeValues(values: number[]) {
    onChange({ ...arp.lanes, [laneId]: values });
  }

  function draw(ctx: CanvasRenderingContext2D, width: number, height: number) {
    clearViz(ctx, width, height);

    const values = getValues();
    const now = position();
    const playedStep = now == null ? null : Math.floor(now) % values.length;

    const stepWidth = (width - GUTTER_WIDTH) / values.length;
    const valueToY = (value: number) => height * (1 - laneLevel(lane, value));

    drawSteps(ctx, width, height, values.length, playedStep);
    hLine(ctx, valueToY(lane.neutral), width, VIZ_COLORS.muted);

    vizLabel(ctx, lane.format(lane.max), LABEL_MARGIN, LABEL_MARGIN);
    vizLabel(ctx, lane.format(lane.min), LABEL_MARGIN, height - LABEL_HEIGHT);

    values.forEach((value, step) => {
      const x = GUTTER_WIDTH + step * stepWidth;
      const top = Math.min(valueToY(value), valueToY(0));
      const barHeight = Math.abs(valueToY(value) - valueToY(0));
      const color = step == playedStep ? VIZ_COLORS.primary : VIZ_COLORS.primarySoft;

      if (barHeight != 0) {
        drawBlock(ctx, x, top, stepWidth, barHeight, color);
      }

      if (value != lane.neutral && stepWidth >= MIN_LABELED_WIDTH) {
        // We keep the label on the empty side of the step, so that it's always readable.
        const labelY = laneLevel(lane, value) > 0.5 && lane.min < 0
          ? height - LABEL_HEIGHT
          : LABEL_MARGIN;

        vizLabel(ctx, lane.format(value), x + stepWidth / 2, labelY, "center", VALUE_COLOR);
      }
    });
  }

  function beginStroke(ev: React.PointerEvent): Stroke {
    const isResetting = ev.button == 2;

    return {
      draw(at) {
        const value = isResetting ? lane.neutral : laneValue(lane, at.level);
        changeValues(withStep(getValues(), at.step, value));
      }
    };
  }

  function isChanged(id: ArpLaneId) {
    return arp.lanes[id].some(x => x != ARP_LANES[id].neutral);
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex justify-between items-center gap-4">
        <div className="flex gap-1 -ml-1.5">
          {
            ARP_LANE_IDS.map(id => (
              <button
                key={id}
                onClick={() => setLaneId(id)}
                className={`
                  nodrag px-1.5 py-0.5 rounded-sm font-semibold transition-colors cursor-pointer
                  ${id == laneId ? "text-primary bg-primary/10" : "text-gray-500 hover:text-gray-900 hover:bg-gray-100"}
                `}
                title={isChanged(id) ? "This lane affects the pattern" : undefined}
                aria-pressed={id == laneId}
              >
                {ARP_LANES[id].name}{isChanged(id) ? "*" : ""}
              </button>
            ))
          }
        </div>

        <LoopTools
          values={getValues}
          neutral={lane.neutral}
          onChange={changeValues}
          name={`${lane.name} lane`}
        />
      </div>

      <StepCanvas
        height={LANE_HEIGHT}
        draw={draw}
        stepCount={() => getValues().length}
        beginStroke={beginStroke}
        ariaLabel={`${lane.name} of each step`}
      />
    </div>
  );
}
