import * as flow from "@xyflow/react";
import { memo } from "react";

import { makeNodeFactory } from "../basis";
import { VstNodeSerializer, VstNodeState } from "../vstBasis";
import { VstNodeFrame } from "../vstFrame";
import { AudioDestination, AudioGenerator, InstrumentNodeData, NoteEvent } from "../../graph";

export class VstInstrumentNodeData extends InstrumentNodeData {
  vst: VstNodeState;
  generator: VstAudioGenerator;

  constructor() {
    super();

    this.vst = new VstNodeState("instrument", this.parameters);
    this.generator = new VstAudioGenerator(this.vst);
  }

  waitForRenderedBlocks(count: number) {
    return this.vst.waitForRenderedBlocks(count);
  }

  afterRender() {
    this.vst.dispose();
  }
}

export class VstAudioGenerator implements AudioGenerator {
  constructor(private vst: VstNodeState) { }

  accept(events: NoteEvent[]) {
    this.vst.plugin?.playNotes(events);
  }

  connectTo(dst: AudioDestination) {
    dst.accept(this.vst.output);
  }

  disconnect() {
    this.vst.output.disconnect();
  }
}

export class VstInstrumentNodeSerializer extends VstNodeSerializer<VstInstrumentNodeData> {
  type = "vst-instrument";
  make() { return new VstInstrumentNodeData(); }
}

export type VstInstrumentNode = flow.Node<VstInstrumentNodeData, "vst-instrument">;

/** Creates a new `VstInstrumentNode` with a random ID. */
export const createVstInstrumentNode = makeNodeFactory("vst-instrument", () => new VstInstrumentNodeData());

export const VstInstrumentNodeRenderer = memo(function VstInstrumentNodeRenderer(
  { id, data }: flow.NodeProps<flow.Node<VstInstrumentNodeData>>
) {
  return (
    <VstNodeFrame
      id={id} vst={data.vst}
      title="VST instrument"
    />
  );
});
