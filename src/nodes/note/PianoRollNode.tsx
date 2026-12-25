import * as flow from "@xyflow/react";
import { memo } from "react";
import { RiPianoFill } from "@remixicon/react";

import type { NodeTypeDescriptor } from "..";
import { makeNodeFactory } from "../basis";
import { NOTE_OUTPUT_HID, NoteGeneratorNodeData, PlainNoteGenerator } from "../../graph";
import { FlatNodeDataSerializer, FlatSerializerSpec } from "../../serializer";
import { useBoundState } from "../../hooks";
import { includeUnique } from "../../util";
import { MOD_KEY } from "../../environment";
import { DEFAULT_BPM, MAX_BPM, MIN_BPM } from "../../transport";
import { divisionTicks, heldPitches, Pattern, PatternNote, patternPosition, secondsToTicks } from "../../pianoRoll";

import { NodePort } from "../../components/NodePort";
import { PlainField } from "../../components/PlainField";
import { CheckboxField } from "../../components/CheckboxField";
import { SliderField } from "../../components/SliderField";
import { PianoRoll } from "../../components/PianoRoll";
import { VestigeNodeBase } from "../../components/VestigeNodeBase";

/** The length of the shortest possible pattern, in ticks. */
const MIN_PATTERN_LENGTH = divisionTicks("1/32");

/** The length of the pattern of new nodes, in ticks. */
const DEFAULT_PATTERN_LENGTH = divisionTicks("2bar");

/** The time between two consecutive notes of the same pitch, in seconds. */
// Instruments only see a repeated note if the graph gets traced at least once while it's released.
// This should be larger than the interval between two traces.
const REPEAT_GAP = 0.025;

export class PianoRollGenerator implements PlainNoteGenerator, Pattern {
  inputs = 0 as const;
  notes: PatternNote[] = [];
  length = DEFAULT_PATTERN_LENGTH;
  loop = true;
  bpm = DEFAULT_BPM;

  /** The identifier of the note division that notes are aligned to while editing. */
  division = "1/16";

  /** The pitch the user is currently listening to in the editor, if any. */
  previewedPitch: number | null = null;

  lastNotes: number[] = [];

  /** The last played position of the pattern, in ticks. If `null`, the pattern isn't playing. */
  lastPosition: number | null = null;

  generate(time: number): number[] {
    const position = patternPosition(this, secondsToTicks(time, this.bpm));
    const pitches = position == null
      ? []
      : heldPitches(this, position, secondsToTicks(REPEAT_GAP, this.bpm));

    this.lastPosition = position;
    this.lastNotes = this.previewedPitch == null
      ? pitches
      : includeUnique(pitches, this.previewedPitch);

    return this.lastNotes;
  }

  /** Forgets the current position. Should be called when playback stops. */
  resetPosition() {
    this.lastPosition = null;
    this.lastNotes = [];
  }
}

export class PianoRollNodeData extends NoteGeneratorNodeData {
  generator = new PianoRollGenerator();

  onPlaybackStop() {
    this.generator.resetPosition();
  }
};

export class PianoRollNodeSerializer extends FlatNodeDataSerializer<PianoRollNodeData> {
  type = "piano-roll";
  dataFactory = () => new PianoRollNodeData();

  spec: FlatSerializerSpec<PianoRollNodeData> = {
    l: this.prop(self => self.generator).with("length"),
    r: this.prop(self => self.generator).with("loop"),
    t: this.prop(self => self.generator).with("bpm"),
    v: this.prop(self => self.generator).with("division"),
    n: {
      get(self) {
        return self.generator.notes.map(x => [x.pitch, x.start, x.length]);
      },

      set(self, data: [number, number, number][]) {
        self.generator.notes = data.map(([pitch, start, length]) => ({ pitch, start, length }));
      }
    }
  };
}

export type PianoRollNode = flow.Node<PianoRollNodeData, "piano-roll">;

/** Creates a new `PianoRollNode` with a random ID. */
export const createPianoRollNode = makeNodeFactory("piano-roll", () => new PianoRollNodeData());

const CONTROLS: [string, string][] = [
  ["Click", "add a note"],
  ["Drag", "move a note, or resize it by its right edge"],
  ["Right click", "delete notes"],
  [`${MOD_KEY}+drag`, "select notes"],
  ["Shift+drag", "copy a note, or draw one of any length"],
  ["Alt+drag", "ignore the grid"],
  [`${MOD_KEY}+D`, "repeat selected notes"],
  ["Arrow keys", "move selected notes"],
  ["Scroll", `move around, or zoom with ${MOD_KEY}`]
];

/** Provides a `NodeTypeDescriptor` which describes piano roll nodes. */
export const PIANO_ROLL_NODE_DESCRIPTOR = {
  displayName: "Piano Roll",
  icon: cls => <RiPianoFill className={cls}/>,
  help: <>
    <p>
      The <b>piano roll</b> node plays a pattern of notes that you draw yourself. The pattern can
      have any <b>length</b>. If <b>loop</b> is turned off, it only plays once, when playback starts.
    </p>

    <p>
      Piano rolls with the same tempo always play in sync. You can also change the length of the
      pattern by dragging the marker above the notes.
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
  create: createPianoRollNode
} satisfies NodeTypeDescriptor;

export const PianoRollNodeRenderer = memo(function PianoRollNodeRenderer(
  { id, data }: flow.NodeProps<flow.Node<PianoRollNodeData>>
) {
  const gen = data.generator;

  const [bpm, setBpm] = useBoundState(gen, "bpm");
  const [division, setDivision] = useBoundState(gen, "division");
  const [, setLength] = useBoundState(gen, "length");
  const [loop, setLoop] = useBoundState(gen, "loop");

  function handleLengthChange(ticks: number) {
    setLength(Math.max(MIN_PATTERN_LENGTH, ticks));
  }

  return (
    <VestigeNodeBase
      id={id} onRemove={() => {}}
      className="w-[860px]"
      name="Piano Roll"
      resizable={{ minWidth: 520, minHeight: 676 }}
      help={PIANO_ROLL_NODE_DESCRIPTOR.help}
    >
      <div className="flex flex-col gap-6 flex-1 min-h-0">
        <NodePort nodeId={id} handleId={NOTE_OUTPUT_HID} kind="output" type="notes">
          <PlainField align="right" name="notes" />
        </NodePort>

        <SliderField
          name="tempo"
          min={MIN_BPM} max={MAX_BPM} value={bpm} step={0.01}
          valueStringifier={x => `${Math.round(x * 100) / 100} BPM`}
          onChange={setBpm}
        />

        <CheckboxField name="loop" value={loop} onChange={setLoop} />

        <PianoRoll
          pattern={gen}
          division={division} onDivisionChange={setDivision}
          position={() => gen.lastPosition}
          playedPitches={() => gen.lastNotes}
          onPreview={pitch => gen.previewedPitch = pitch}
          onLengthChange={handleLengthChange}
        />
      </div>
    </VestigeNodeBase>
  );
});
