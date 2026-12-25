import * as flow from "@xyflow/react";
import { memo } from "react";
import { RiDice3Fill } from "@remixicon/react";

import type { NodeTypeDescriptor } from "..";
import { makeNodeFactory } from "../basis";
import { NOTE_INPUT_HID_MAIN, NOTE_OUTPUT_HID, NoteGeneratorNodeData, ParametricNoteGenerator } from "../../graph";
import { assert } from "../../util";
import { FlatNodeDataSerializer } from "../../serializer";
import { useBoundState, useNoteGeneratorSync, useTempoSync } from "../../hooks";

import { NodePort } from "../../components/NodePort";
import { PlainField } from "../../components/PlainField";
import { VestigeNodeBase } from "../../components/VestigeNodeBase";
import { SliderField } from "../../components/SliderField";
import { CheckboxField } from "../../components/CheckboxField";
import { ArpeggioRoll } from "../../components/ArpeggioRoll";
import { ArpeggioLaneEditor, ArpeggioStepEditor } from "../../components/ArpeggioEditor";
import { midiToName } from "../../audioUtil";
import { REPEAT_GAP } from "../../pianoRoll";
import { DEFAULT_BPM, divisionLength } from "../../transport";
import { Arpeggio, ArpSteps, CLASSIC_PRESETS, CUSTOM_PRESET, heldArpPitches, makeNeutralLanes, MAX_ARP_OCTAVES, RANDOM_PRESET, SHUFFLE_PRESET, TRANCE_PRESETS } from "../../arpeggio";
import { DivisionField, SyncToggle } from "../../components/TempoSync";

const MIN_SPEED = 0.05;
const MAX_SPEED = 2;

type NoteInputHandle = typeof NOTE_INPUT_HID_MAIN; // we only accept one note input (the main one)

export class ArpeggiatorGenerator implements ParametricNoteGenerator<NoteInputHandle>, Arpeggio {
  inputs = 1 as const;
  preset = "UP";
  customSteps: ArpSteps = [];
  octaves = 1;
  lanes = makeNeutralLanes();
  swing = 0;
  retrigger = true;
  speed = 0.25;
  sync = false;
  division = "1/16";
  bpm = DEFAULT_BPM;
  lastNotes: number[] = [];
  lastInput: number[] = [];
  lastTime: number = 0;

  /** The last input that had any notes. */
  lastChord: number[] = [];

  /** If `true`, the arpeggiator has received its input since the start of playback. */
  playing = false;

  /** The duration of a single step, in seconds. */
  get stepLength() {
    return this.sync ? divisionLength(this.division, this.bpm) : this.speed;
  }

  /** The time since the start of playback, in steps. */
  get position() {
    return this.lastTime / this.stepLength;
  }

  generate(time: number, inputs: Map<NoteInputHandle, number[]>): number[] {
    const input = inputs.get("in-notes-main");
    assert(input, "no 'in-notes-main' input was provided");

    this.playing = true;
    this.lastTime = time;
    this.lastInput = [...input].sort((a, b) => a - b);

    if (input.length != 0) {
      this.lastChord = this.lastInput;
    }

    this.lastNotes = heldArpPitches(
      this,
      this.lastInput,
      this.position,
      REPEAT_GAP / this.stepLength
    );

    return this.lastNotes;
  }

  /** Forgets the current position. Should be called when playback stops. */
  resetPosition() {
    this.playing = false;
    this.lastTime = 0;
    this.lastNotes = [];
  }
}

export class ArpeggiatorNodeData extends NoteGeneratorNodeData<NoteInputHandle> {
  generator = new ArpeggiatorGenerator();

  onPlaybackStop() {
    this.generator.resetPosition();
  }
};

export class ArpeggiatorNodeSerializer extends FlatNodeDataSerializer<ArpeggiatorNodeData> {
  type = "arpeggiator";
  dataFactory = () => new ArpeggiatorNodeData();

  spec = {
    m: this.prop(self => self.generator).with("preset"),
    s: this.prop(self => self.generator).with("speed"),
    y: this.prop(self => self.generator).with("sync", false), // since Vestige 0.6.0
    v: this.prop(self => self.generator).with("division", "1/16"), // since Vestige 0.6.0
    t: this.prop(self => self.generator).with("bpm", DEFAULT_BPM), // since Vestige 0.6.0
    c: this.prop(self => self.generator).with("customSteps", []), // since Vestige 0.6.0
    o: this.prop(self => self.generator).with("octaves", 1), // since Vestige 0.6.0
    l: this.prop(self => self.generator).with("lanes", makeNeutralLanes()), // since Vestige 0.6.0
    w: this.prop(self => self.generator).with("swing", 0), // since Vestige 0.6.0

    // Repeated notes used to be held. We keep it that way for older projects.
    r: this.prop(self => self.generator).with("retrigger", false) // since Vestige 0.6.0
  };
}

const CONTROLS: [string, string][] = [
  ["Click", "set the note of a step, or remove it"],
  ["Drag", "draw across many steps"],
  ["Shift+click", "add another note to a step"],
  ["Right click", "clear a step"]
];

export type ArpeggiatorNode = flow.Node<ArpeggiatorNodeData, "arpeggiator">;

/** Creates a new `ArpeggiatorNode` with a random ID. */
export const createArpeggiatorNode = makeNodeFactory("arpeggiator", () => new ArpeggiatorNodeData());

/** Provides a `NodeTypeDescriptor` which describes arpeggiator nodes. */
export const ARPEGGIATOR_NOTE_DESCRIPTOR = {
  displayName: "Arpeggiator",
  icon: cls => <RiDice3Fill className={cls}/>,
  help: <>
    <p>
      The <b>arpeggiator</b> node breaks down a chord into individual notes, creating what is commonly
      called an <b>arpeggio</b>. The <b>pattern</b> determines which notes are played next, and
      the <b>step</b> is how long each of them lasts.
    </p>

    <p>
      Each row of the pattern is a note of the chord, starting from the lowest one. Rows above the
      chord repeat it an octave higher. When you edit a built-in pattern, it becomes your
      own <b>custom</b> pattern, and replaces the previous one.
    </p>

    <p>
      The lanes below the pattern change the <b>octave</b>, <b>semitones</b>, <b>gate</b> (length)
      and <b>repeats</b> of each step. Every lane can have a different amount of steps, which makes
      the arpeggio take longer to repeat.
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
  create: createArpeggiatorNode
} satisfies NodeTypeDescriptor;

export const ArpeggiatorNodeRenderer = memo(function ArpeggiatorNodeRenderer(
  { id, data }: flow.NodeProps<flow.Node<ArpeggiatorNodeData>>
) {
  const gen = data.generator;

  const [preset, setPreset] = useBoundState(gen, "preset");
  const [, setCustomSteps] = useBoundState(gen, "customSteps");
  const [octaves, setOctaves] = useBoundState(gen, "octaves");
  const [, setLanes] = useBoundState(gen, "lanes");
  const [swing, setSwing] = useBoundState(gen, "swing");
  const [retrigger, setRetrigger] = useBoundState(gen, "retrigger");
  const [speed, setSpeed] = useBoundState(gen, "speed");
  const { sync, onSyncChange, division, setDivision, bpm, setBpm } = useTempoSync(
    gen,
    () => speed
  );

  const notes = useNoteGeneratorSync(() => gen.lastNotes);

  function getPlayedPosition() {
    return gen.playing ? gen.position : null;
  }

  function handleStepsChange(steps: ArpSteps) {
    setCustomSteps(steps);
    setPreset(CUSTOM_PRESET);
  }

  return (
    <VestigeNodeBase
      id={id} onRemove={() => {}}
      className="w-[520px]"
      name="Arpeggiator"
      help={ARPEGGIATOR_NOTE_DESCRIPTOR.help}
    >
      <div className="flex flex-col gap-6 w-full">
        <div className="flex justify-between gap-4">
          <NodePort nodeId={id} handleId={NOTE_INPUT_HID_MAIN} kind="input" type="notes">
            <PlainField name="chord" />
          </NodePort>

          <NodePort nodeId={id} handleId={NOTE_OUTPUT_HID} kind="output" type="notes">
            <PlainField align="right" name="notes" />
          </NodePort>
        </div>

        <div className="flex flex-col gap-1">
          <div className="flex justify-between items-baseline">
            <span className="font-semibold">preview</span>
            <span className={`tabular-nums font-semibold ${notes.length == 0 ? "text-gray-400" : "text-primary"}`}>
              { notes.length == 0 ? "-" : notes.map(midiToName).join(" ") }
            </span>
          </div>

          <ArpeggioRoll
            arp={gen}
            chord={() => gen.lastInput}
            position={() => gen.position}
          />
        </div>

        <ArpeggioStepEditor
          arp={gen}
          chord={() => gen.lastChord}
          position={getPlayedPosition}
          onChange={handleStepsChange}
        >
          <label className="flex items-center gap-2">
            <span className="font-semibold">pattern</span>

            <select
              value={preset} onChange={ev => setPreset(ev.target.value)}
              className="nodrag select select-primary select-sm w-52"
            >
              { gen.customSteps.length == 0 ? <></> : <option value={CUSTOM_PRESET}>custom</option> }

              <optgroup label="classic">
                { CLASSIC_PRESETS.map(x => <option key={x.id} value={x.id}>{x.name}</option>) }
              </optgroup>

              <optgroup label="trance">
                { TRANCE_PRESETS.map(x => <option key={x.id} value={x.id}>{x.name}</option>) }
              </optgroup>

              <optgroup label="random">
                <option value={RANDOM_PRESET}>random</option>
                <option value={SHUFFLE_PRESET}>random (no repeats)</option>
              </optgroup>
            </select>
          </label>
        </ArpeggioStepEditor>

        <ArpeggioLaneEditor arp={gen} position={getPlayedPosition} onChange={setLanes} />

        {
          preset == CUSTOM_PRESET ? <></> : (
            <SliderField
              name="octaves"
              value={octaves} onChange={setOctaves}
              min={1} max={MAX_ARP_OCTAVES}
            />
          )
        }

        {
          sync ? (
            <DivisionField
              name="step"
              value={division} onChange={setDivision}
              bpm={bpm} onBpmChange={setBpm}
              onSyncedChange={onSyncChange}
              maxBeats={4}
            />
          ) : (
            <SliderField
              name="step"
              value={speed} onChange={setSpeed}
              min={MIN_SPEED} max={MAX_SPEED} step={0.01}
              valueStringifier={x => `${Math.round(x * 1000)} ms`}
              valueParser={x => x / 1000}
              headerAccessory={<SyncToggle synced={false} onChange={onSyncChange}/>}
            />
          )
        }

        <SliderField
          name="swing"
          value={swing * 100} onChange={x => setSwing(x / 100)}
          min={0} max={100} isPercentage
        />

        <CheckboxField
          name="retrigger repeated notes"
          value={retrigger} onChange={setRetrigger}
        />
      </div>
    </VestigeNodeBase>
  );
});
