import * as tone from "tone";
import * as flow from "@xyflow/react";
import { memo, useEffect, useState } from "react";
import { RiRhythmFill } from "@remixicon/react";

import type { NodeTypeDescriptor } from "..";
import { makeNodeFactory } from "../basis";
import { Automatable, AudioDestination, AudioEffect, EffectNodeData, paramHandleId, SIGNAL_INPUT_HID_MAIN, SIGNAL_OUTPUT_HID, unaryAudioDestination } from "../../graph";
import { formatMilliseconds } from "../../audioUtil";
import { ShapePoints, shapeValueAt } from "../../lfoShape";
import { assert, clamp, invLogLerp, logLerp } from "../../util";
import { FlatNodeDataSerializer, FlatSerializerSpec } from "../../serializer";
import { useBoundState, useTempoSync } from "../../hooks";
import { DEFAULT_BPM, divisionBeats, divisionLength, NOTE_DIVISIONS, TempoSynced } from "../../transport";

import { LfoShapeEditor } from "../../components/LfoShapeEditor";
import { NodePort } from "../../components/NodePort";
import { PlainField } from "../../components/PlainField";
import { SliderField } from "../../components/SliderField";
import { DivisionField, SyncToggle } from "../../components/TempoSync";
import { VestigeNodeBase } from "../../components/VestigeNodeBase";

/** The shortest length of a cycle that isn't synced to a tempo, in seconds. */
const MIN_LENGTH = 0.05;

/** The longest length of a cycle that isn't synced to a tempo, in seconds. */
const MAX_LENGTH = 30;

/** The value of the grid setting that turns the grid off. */
const NO_GRID = "off";

/** The longest note division that can be used as a grid, in beats. */
const MAX_GRID_BEATS = 4;

/** The amount of values we calculate for each second of a cycle. */
// Instant changes of the volume are spread over the time between two values. A millisecond is long
// enough to not cause loud clicks, but still short enough to sound instant.
const VALUES_PER_SECOND = 1000;

/** The smallest amount of values that a cycle consists of. */
const MIN_VALUES = 64;

/** The time it takes to switch to a new shape during playback, in seconds. */
const SWITCH_TIME = 0.005;

/** The shape that new nodes start with, which resembles sidechain compression. */
const DEFAULT_SHAPE: ShapePoints = [
  { x: 0, y: 0, tension: 0.2 },
  { x: 0.5, y: 1, tension: 0 },
  { x: 1, y: 1, tension: 0 }
];

export class VolumeLfoNodeData extends EffectNodeData {
  effect = new VolumeLfoAudioEffect();
  parameters = {
    "param-scale": new Automatable(x => this.effect.scale.gain.value = x)
  };

  /** The identifier of the note division that points are aligned to, or `NO_GRID`. */
  grid: string = "1/32";

  onTick(time: number) {
    this.effect.onTick(time);
  }

  onPlaybackStop() {
    this.effect.onPlaybackStop();
  }
};

/** Represents an audio source that repeats a shape, and the parameters it was created with. */
interface Modulator {
  source: tone.ToneBufferSource;
  points: ShapePoints;
  cycleLength: number;
}

export class VolumeLfoAudioEffect implements AudioEffect, TempoSynced {
  /** The node that receives the signal, before its volume is changed. */
  in = new tone.Gain();

  /** Determines how much the LFO affects the signal, from 0.0 to 1.0. */
  scale = new tone.Gain(1);

  /** The shape of a single cycle, where each value is the volume of the signal. */
  points = DEFAULT_SHAPE;

  /** The length of a single cycle, in seconds. Ignored if `sync` is `true`. */
  length = 1;

  sync = true;
  division = "1/4";
  bpm = DEFAULT_BPM;

  private out = new tone.Gain();
  private modulator: Modulator | null = null;

  /** The time of the audio context at which playback has started. If `null`, nothing is playing. */
  private startTime: number | null = null;

  constructor() {
    this.in.connect(this.out);

    // The volume is 1 by default, and the modulator adds a value from -1 to 0 to it. This way, the
    // scale only needs to multiply what the modulator outputs.
    this.scale.connect(this.out.gain);
  }

  /** The length of a single cycle, in seconds, taking tempo sync into account. */
  get cycleLength() {
    return this.sync ? divisionLength(this.division, this.bpm) : this.length;
  }

  /**
   * The time since the start of playback, in seconds, of the audio that is currently being
   * processed. If `null`, nothing is playing.
   */
  get currentTime() {
    if (this.startTime == null)
      return null;

    return Math.max(0, this.in.immediate() - this.startTime);
  }

  /** Should be called on each Tone.js tick, with the time since the start of playback. */
  onTick(time: number) {
    const hasStarted = this.startTime == null;
    this.startTime = this.in.now() - time;

    const hasChanged =
      this.modulator?.points != this.points ||
      this.modulator.cycleLength != this.cycleLength;

    if (hasStarted || hasChanged) {
      this.startModulator(time);
    }
  }

  /** Should be called when playback stops. */
  onPlaybackStop() {
    // We leave the modulator running, as the audio takes a moment to fade out. It gets replaced
    // once playback starts again.
    this.startTime = null;
  }

  private startModulator(time: number) {
    const { points, cycleLength } = this;
    const context = this.in.context;
    const now = this.in.now();

    const valueCount = Math.max(MIN_VALUES, Math.round(cycleLength * VALUES_PER_SECOND));
    const buffer = context.createBuffer(1, valueCount, context.sampleRate);
    const values = Float32Array.from(
      { length: valueCount },
      (_, i) => shapeValueAt(points, i / valueCount) - 1
    );

    buffer.copyToChannel(values, 0);

    const previous = this.modulator;
    const source = new tone.ToneBufferSource({
      context,
      url: buffer,
      loop: true,
      playbackRate: buffer.duration / cycleLength,
      fadeIn: previous ? SWITCH_TIME : 0,
      fadeOut: SWITCH_TIME,

      // Tone.js only disposes sources that have a handler for this event.
      onended: () => {}
    });

    // We align cycles to the beginning of playback, just like every other tempo-synced node.
    const phase = (time / cycleLength) % 1;
    source.connect(this.scale);
    source.start(now, phase * buffer.duration);
    previous?.source.stop(now);

    this.modulator = { source, points, cycleLength };
  }

  connectTo(dst: AudioDestination): void {
    dst.accept(this.out);
  }

  disconnect() {
    this.out.disconnect();
  }

  dispose() {
    this.disconnect();
    this.modulator?.source.dispose();
    this.in.dispose();
    this.scale.dispose();
    this.out.dispose();
  }

  getConnectDestination(handleId: string) {
    assert(handleId == SIGNAL_INPUT_HID_MAIN, `Unknown signal input handle ID ${handleId}`);
    return unaryAudioDestination(this.in);
  }
}

export class VolumeLfoNodeSerializer extends FlatNodeDataSerializer<VolumeLfoNodeData> {
  type = "volume-lfo";
  dataFactory = () => new VolumeLfoNodeData();

  spec: FlatSerializerSpec<VolumeLfoNodeData> = {
    ps: this.prop(self => self.parameters["param-scale"]).with("controlledBy"),
    s: this.prop(self => self.effect.scale.gain).with("value"),
    l: this.prop(self => self.effect).with("length"),
    y: this.prop(self => self.effect).with("sync"),
    v: this.prop(self => self.effect).with("division"),
    t: this.prop(self => self.effect).with("bpm"),
    g: this.prop("grid"),
    p: {
      get: self => self.effect.points.map(({ x, y, tension }) => [x, y, tension]),
      set: (self, data: [number, number, number][]) => {
        self.effect.points = data.map(([x, y, tension]) => ({ x, y, tension }));
      }
    }
  };
}

export type VolumeLfoNode = flow.Node<VolumeLfoNodeData, "volume-lfo">;

/** Creates a new `VolumeLfoNode` with a random ID. */
export const createVolumeLfoNode = makeNodeFactory("volume-lfo", () => new VolumeLfoNodeData());

const CONTROLS: [string, string][] = [
  ["Click", "add a point"],
  ["Drag", "move a point, or bend a line by the handle in its middle"],
  ["Right click", "delete a point, or straighten a line"],
  ["Alt+drag", "ignore the grid"]
];

/** Provides a `NodeTypeDescriptor` which describes volume LFO nodes. */
export const VOLUME_LFO_NODE_DESCRIPTOR = {
  displayName: "Volume LFO",
  icon: cls => <RiRhythmFill className={cls}/>,
  help: <>
    <p>
      The <b>volume LFO</b> node repeatedly changes the volume of a signal, following a shape that
      you draw. You can use it to make pads pump along with a kick drum, or to chop up long notes.
    </p>

    <p>
      The shape can either last for a note division at a given tempo, or for any amount of time if
      you turn off tempo sync. Lower the <b>scale</b> to make the effect more subtle - the shaded
      area shows how loud the signal will be. The input signal is displayed behind the shape.
    </p>

    <table className="w-full mt-3">
      <tbody>
        {
          CONTROLS.map(([keys, action]) => (
            <tr key={keys}>
              <td className="py-1.5 pr-3 whitespace-nowrap"><kbd className="kbd kbd-xs">{keys}</kbd></td>
              <td className="py-1.5 text-gray-600">{action}</td>
            </tr>
          ))
        }
      </tbody>
    </table>
  </>,
  create: createVolumeLfoNode
} satisfies NodeTypeDescriptor;

const LOG_MIN_LENGTH = Math.log10(MIN_LENGTH);
const LOG_MAX_LENGTH = Math.log10(MAX_LENGTH);

/** Converts a percentage to the length of a cycle, in seconds. */
function scalarToLength(x: number) {
  return logLerp(x / 100, LOG_MIN_LENGTH, LOG_MAX_LENGTH);
}

/** Inverse of `scalarToLength`. */
function lengthToScalar(x: number) {
  return invLogLerp(x, LOG_MIN_LENGTH, LOG_MAX_LENGTH) * 100;
}

export const VolumeLfoNodeRenderer = memo(function VolumeLfoNodeRenderer(
  { id, data }: flow.NodeProps<flow.Node<VolumeLfoNodeData>>
) {
  const lfo = data.effect;

  const [points, setPoints] = useBoundState(lfo, "points");
  const [length, setLength] = useBoundState(lfo, "length");
  const [grid, setGrid] = useBoundState(data, "grid");
  const [scale, setScale] = useState(lfo.scale.gain.value * 100);
  const { sync, onSyncChange, division, setDivision, bpm, setBpm } = useTempoSync(
    lfo,
    () => length
  );

  useEffect(() => {
    if (!data.parameters["param-scale"].isAutomated()) {
      lfo.scale.gain.value = scale / 100;
    }
  }, [data, lfo, scale]);

  /** Converts beats to a part of the cycle. Returns `null` if they don't fit in it. */
  function beatsToStep(beats: number) {
    const step = beats / divisionBeats(division);
    return sync && step < 1 ? step : null;
  }

  return (
    <VestigeNodeBase
      id={id} onRemove={() => data.effect.dispose()}
      className="w-[480px]"
      name="Volume LFO"
      help={VOLUME_LFO_NODE_DESCRIPTOR.help}
    >
      <div className="flex flex-col gap-6">
        <div className="flex justify-between gap-4">
          <NodePort nodeId={id} handleId={SIGNAL_INPUT_HID_MAIN} kind="input" type="signal">
            <PlainField name="input" />
          </NodePort>

          <NodePort nodeId={id} handleId={SIGNAL_OUTPUT_HID} kind="output" type="signal">
            <PlainField align="right" name="output" />
          </NodePort>
        </div>

        <div className="flex flex-col gap-2">
          <div className="flex justify-between items-center gap-4 h-6">
            <span className="font-semibold">shape</span>

            {
              !sync ? <></> : (
                <label className="flex items-center gap-2 text-gray-500">
                  grid

                  <select
                    value={grid} onChange={ev => setGrid(ev.target.value)}
                    className="nodrag select select-primary select-xs w-32"
                  >
                    <option value={NO_GRID}>off</option>

                    {
                      NOTE_DIVISIONS
                        .filter(x => x.beats <= MAX_GRID_BEATS)
                        .map(x => <option key={x.id} value={x.id}>{x.label}</option>)
                    }
                  </select>
                </label>
              )
            }
          </div>

          <LfoShapeEditor
            points={points} onChange={setPoints}
            source={lfo.in}
            time={() => lfo.currentTime}
            cycleLength={lfo.cycleLength}
            scale={() => lfo.scale.gain.value}
            gridStep={grid == NO_GRID ? null : beatsToStep(divisionBeats(grid))}
            beatStep={beatsToStep(1)}
          />
        </div>

        {
          sync ? (
            <DivisionField
              name="length"
              value={division} onChange={setDivision}
              bpm={bpm} onBpmChange={setBpm}
              onSyncedChange={onSyncChange}
            />
          ) : (
            <SliderField
              name="length"
              min={0} max={100} value={lengthToScalar(length)} step={0.1}
              valueStringifier={x => formatMilliseconds(scalarToLength(x))}
              valueParser={x => lengthToScalar(clamp(x / 1000, MIN_LENGTH, MAX_LENGTH))}
              onChange={x => setLength(scalarToLength(x))}
              headerAccessory={<SyncToggle synced={false} onChange={onSyncChange}/>}
            />
          )
        }

        <NodePort nodeId={id} handleId={paramHandleId("scale")} kind="input" type="value">
          <SliderField
            name="scale"
            min={0} max={100} value={scale} isPercentage
            onChange={setScale}
            automatable={data.parameters["param-scale"]}
            automatableDisplay={() => lfo.scale.gain.value * 100}
          />
        </NodePort>
      </div>
    </VestigeNodeBase>
  );
});
