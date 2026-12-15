import * as flow from "@xyflow/react";
import { memo } from "react";

import { makeNodeFactory } from "../basis";
import { VstNodeSerializer, VstNodeState } from "../vstBasis";
import { VstNodeFrame } from "../vstFrame";
import { AudioDestination, AudioEffect, EffectNodeData, SIGNAL_INPUT_HID_MAIN, unaryAudioDestination } from "../../graph";
import { assert } from "../../util";

export class VstEffectNodeData extends EffectNodeData {
  vst: VstNodeState;
  effect: VstAudioEffect;

  constructor() {
    super();

    this.vst = new VstNodeState("effect", this.parameters);
    this.effect = new VstAudioEffect(this.vst);
  }

  waitForRenderedBlocks(count: number) {
    return this.vst.waitForRenderedBlocks(count);
  }

  afterRender() {
    this.vst.dispose();
  }
}

export class VstAudioEffect implements AudioEffect {
  constructor(private vst: VstNodeState) { }

  connectTo(dst: AudioDestination) {
    dst.accept(this.vst.output);
  }

  disconnect() {
    this.vst.output.disconnect();
  }

  getConnectDestination(handleId: string) {
    assert(handleId == SIGNAL_INPUT_HID_MAIN, `Unknown signal input handle ID ${handleId}`);
    return unaryAudioDestination(this.vst.input);
  }
}

export class VstEffectNodeSerializer extends VstNodeSerializer<VstEffectNodeData> {
  type = "vst-effect";
  make() { return new VstEffectNodeData(); }
}

export type VstEffectNode = flow.Node<VstEffectNodeData, "vst-effect">;

/** Creates a new `VstEffectNode` with a random ID. */
export const createVstEffectNode = makeNodeFactory("vst-effect", () => new VstEffectNodeData());

export const VstEffectNodeRenderer = memo(function VstEffectNodeRenderer(
  { id, data }: flow.NodeProps<flow.Node<VstEffectNodeData>>
) {
  return (
    <VstNodeFrame
      id={id} vst={data.vst}
      title="VST effect"
    />
  );
});
