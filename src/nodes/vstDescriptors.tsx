import { RiPlugLine } from "@remixicon/react";

import type { NodeTypeDescriptor } from ".";
import { PluginEntry } from "../vst/plugin";
import { createVstEffectNode } from "./effect/VstEffectNode";
import { createVstInstrumentNode } from "./instrument/VstInstrumentNode";

/**
 * Returns a `NodeTypeDescriptor` which describes nodes that host the given
 * plugin. Each installed plugin is listed as a node type of its own.
 */
export function vstPluginDescriptor(plugin: PluginEntry): NodeTypeDescriptor {
  return {
    displayName: plugin.name,
    icon: cls => <RiPlugLine className={cls}/>,

    // We can't say anything about plugins that the plugins can't say better.
    help: null,
    create(x, y) {
      const node = plugin.kind == "instrument"
        ? createVstInstrumentNode(x, y)
        : createVstEffectNode(x, y);

      // The node shows up right away, and the plugin appears in it once it loads.
      node.data.vst.load(plugin.path, plugin.classId, null, plugin.name);
      return node;
    }
  };
}
