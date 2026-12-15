import { useEffect, useState } from "react";

import { NodeTypeDescriptor } from "../../nodes";
import { isTauri } from "../../environment";
import { findPlugins, PluginEntry } from "../../vst/plugin";
import { vstPluginDescriptor } from "../../nodes/vstDescriptors";
import { ContextMenu, ContextMenuEntry } from "../ContextMenu";

import { PENTATONIC_MELODY_NODE_DESCRIPTOR } from "../../nodes/note/PentatonicMelodyNode";
import { PENTATONIC_CHORDS_NODE_DESCRIPTOR } from "../../nodes/note/PentatonicChordsNode";
import { ARPEGGIATOR_NOTE_DESCRIPTOR } from "../../nodes/note/ArpeggiatorNode";
import { PICK_NOTE_DESCRIPTOR } from "../../nodes/note/PickNoteNode";
import { KEYBOARD_NODE_DESCRIPTOR } from "../../nodes/note/KeyboardNode";

import { SYNTH_NODE_DESCRIPTOR } from "../../nodes/instrument/SynthNode";
import { SAMPLER_NODE_DESCRIPTOR } from "../../nodes/instrument/SamplerNode";
import { STEP_SEQ_NODE_DESCRIPTOR } from "../../nodes/instrument/StepSeqNode";

import { FILTER_NODE_DESCRIPTOR } from "../../nodes/effect/FilterNode";
import { REVERB_NODE_DESCRIPTOR } from "../../nodes/effect/ReverbNode";
import { SHIMMER_NODE_DESCRIPTOR } from "../../nodes/effect/ShimmerNode";
import { DELAY_NODE_DESCRIPTOR } from "../../nodes/effect/DelayNode";
import { CHORUS_NODE_DESCRIPTOR } from "../../nodes/effect/ChorusNode";
import { PHASER_NODE_DESCRIPTOR } from "../../nodes/effect/PhaserNode";
import { STEREO_WIDENER_NODE_DESCRIPTOR } from "../../nodes/effect/StereoWidenerNode";

import { LFO_NODE_DESCRIPTOR } from "../../nodes/LfoNode";
import { MIX_NODE_DESCRIPTOR } from "../../nodes/MixNode";
import { BALANCE_NODE_DESCRIPTOR } from "../../nodes/BalanceNode";
import { MATH_NODE_DESCRIPTOR } from "../../nodes/MathNode";

export function AddNodeMenu({ x, y, show, onNodeChoose }: {
  x: number,
  y: number,
  show: boolean,
  onNodeChoose: (descriptor: NodeTypeDescriptor) => void
}) {
  const plugins = useInstalledPlugins();

  if (x == 1 && y == 1) {
    // Touch devices seem to report the event originating at (1, 1) - in this
    // case, we position the context menu at the top of the page, centered horizontally.
    x = (document.body.clientWidth / 2) - 150;
    y = 96;
  }

  function getEntry(descriptor: NodeTypeDescriptor): ContextMenuEntry {
    return {
      type: "ITEM",
      content: <div className="flex gap-2 items-center">
        {descriptor.icon("w-4 h-4")}
        {descriptor.displayName}
      </div>,
      onChoose: () => onNodeChoose(descriptor)
    };
  }

  /**
   * Returns the menu group that lists all installed plugins of the given kind.
   * Plugins are hosted natively, which isn't possible in the browser.
   */
  function getPluginGroup(kind: PluginEntry["kind"]): ContextMenuEntry[] {
    if (!isTauri())
      return [];

    const ofKind = plugins?.filter(x => x.kind == kind) ?? [];
    let entries = ofKind.map(x => getEntry(vstPluginDescriptor(x)));

    if (!plugins || entries.length == 0) {
      const placeholder = plugins ? "no plugins installed" : "looking for plugins...";
      entries = [{ type: "ITEM", content: <span className="text-gray-400">{placeholder}</span>, onChoose: () => {} }];
    }

    return [{ type: "GROUP", content: "VST plugins", entries, scrollable: true }];
  }

  return (
    <div
      style={{ top: y, left: x }}
      className={`absolute z-50 ${show ? "" : "hidden"}`}
    >
      <ContextMenu
          title="add node"
          openSide={x > (document.body.clientWidth * .65) ? "LEFT" : "RIGHT"}
          entries={[
          {
            type: "GROUP", content: "melodies & chords", entries: [
              getEntry(PENTATONIC_MELODY_NODE_DESCRIPTOR),
              getEntry(PENTATONIC_CHORDS_NODE_DESCRIPTOR),
              getEntry(ARPEGGIATOR_NOTE_DESCRIPTOR),
              getEntry(PICK_NOTE_DESCRIPTOR),
              getEntry(KEYBOARD_NODE_DESCRIPTOR)
            ]
          },
          {
            type: "GROUP", content: "instruments", entries: [
              getEntry(SYNTH_NODE_DESCRIPTOR),
              getEntry(SAMPLER_NODE_DESCRIPTOR),
              getEntry(STEP_SEQ_NODE_DESCRIPTOR),
              ...getPluginGroup("instrument")
            ]
          },
          {
            type: "GROUP", content: "effects", entries: [
              getEntry(FILTER_NODE_DESCRIPTOR),
              getEntry(REVERB_NODE_DESCRIPTOR),
              getEntry(SHIMMER_NODE_DESCRIPTOR),
              getEntry(DELAY_NODE_DESCRIPTOR),
              getEntry(CHORUS_NODE_DESCRIPTOR),
              getEntry(PHASER_NODE_DESCRIPTOR),
              getEntry(STEREO_WIDENER_NODE_DESCRIPTOR),
              ...getPluginGroup("effect")
            ]
          },
          getEntry(LFO_NODE_DESCRIPTOR),
          getEntry(MIX_NODE_DESCRIPTOR),
          getEntry(BALANCE_NODE_DESCRIPTOR),
          getEntry(MATH_NODE_DESCRIPTOR)
      ]}/>
    </div>
  )
}

/**
 * Returns the plugins installed on the system, or `null` while they're being
 * looked for. Always returns `null` outside of the desktop app.
 */
function useInstalledPlugins() {
  const [plugins, setPlugins] = useState<PluginEntry[] | null>(null);

  useEffect(() => {
    if (!isTauri())
      return;

    findPlugins().then(setPlugins);
  }, []);

  return plugins;
}
