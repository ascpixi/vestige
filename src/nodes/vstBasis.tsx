import * as tone from "tone";
import { useSyncExternalStore } from "react";

import { Automatable, paramHandleId } from "../graph";
import { NodeDataSerializer } from "../serializer";
import { isTauri } from "../environment";
import { sleep } from "../util";
import { EditorSize, PluginParameter, VstPlugin } from "../vst/plugin";
import { cachedNodeColors, cacheNodeColors, NodeColors, pickNodeColors, sameNodeColors } from "../vst/nodeColors";

const COLOR_POLL_MS = 50;
const COLOR_FAST_ATTEMPTS = 40;
const COLOR_SLOW_POLL_MS = 1000;
const COLOR_CONFIRM_DELAY_MS = 1000;

/** Represents the kind of plugins a VST node can host. */
export type VstNodeKind = "instrument" | "effect";

/** Identifies the plugin that a VST node uses. */
export interface PluginReference {
  /** The path to the plugin's bundle, on the computer the project was saved on. */
  path: string;

  /** The class ID of the plugin, which tells it apart from others in the same bundle. */
  classId: string;

  name: string;
}

/** A parameter of a plugin that the user chose to show on its node. */
export interface ExposedParameter {
  id: number;
  name: string;

  /** The value of the parameter, in the range of [0.0; 1.0]. */
  value: number;
}

export type VstNodeStatus =
  { type: "LOADING", name: string } |
  { type: "READY", plugin: VstPlugin } |
  { type: "UNAVAILABLE", reason: string };

/** The form a VST node is saved in. */
interface SerializedVstNode {
  /** The plugin, if one was chosen. */
  r?: PluginReference;

  /** The state of the plugin, as returned by `VstPlugin.getState`. */
  s?: Uint8Array;

  /** The parameters exposed on the node. */
  e: {
    i: number,
    n: string,
    v: number,

    /** The ID of the node that automates this parameter, if any. */
    a?: string
  }[];
}

/** Returns the ID of the handle that automates the plugin parameter `id`. */
export function vstParamHandleId(id: number) {
  return paramHandleId(`vst-${id}`);
}

/**
 * Holds the plugin of a VST node, along with everything needed to save and
 * restore it. The audio of the node flows through `input` and `output`, which
 * exist even when no plugin is loaded.
 */
export class VstNodeState {
  status: VstNodeStatus = { type: "UNAVAILABLE", reason: "No plugin was chosen for this node." };
  reference: PluginReference | null = null;
  exposed: ExposedParameter[] = [];

  /** The size of the plugin's editor, once it's shown. */
  editorSize: EditorSize | null = null;

  editorError: string | null = null;

  /**
   * The parameter the user last moved in the plugin's editor, if it isn't exposed
   * already. This makes it easy to automate a control the user is looking at.
   */
  colors: NodeColors | null = null;

  /** The parameter the user last moved in the plugin's editor, if it isn't exposed already. */
  lastMoved: PluginParameter | null = null;

  readonly input = new tone.Gain();
  readonly output = new tone.Gain();

  /**
   * The state the plugin was restored from. We hold onto it when the plugin
   * can't be loaded, so that saving the project again doesn't lose it.
   */
  private savedState: Uint8Array | null = null;

  /** Called with the next parameter the user moves in the plugin's editor. See `learnFrom`. */
  private onLearned: ((parameterId: number) => void) | null = null;

  private listeners = new Set<() => void>();
  private unsubscribers: (() => void)[] = [];
  private bypassed = false;
  private disposed = false;

  constructor(
    readonly kind: VstNodeKind,
    private parameters: Record<string, Automatable>
  ) { }

  /** The loaded plugin, if there is one. */
  get plugin() {
    return this.status.type == "READY" ? this.status.plugin : null;
  }

  /** The name of the plugin, as far as we know it. */
  get name() {
    return this.plugin?.pluginClass.name ?? this.reference?.name ?? null;
  }

  /** `true` while waiting for the user to move the control they want to automate. */
  get isLearning() {
    return this.onLearned != null;
  }

  /** Calls `listener` every time the state changes. Returns a function that stops calling it. */
  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private changed() {
    // React only re-renders when the snapshot changes identity.
    this.status = { ...this.status };
    this.listeners.forEach(x => x());
  }

  /**
   * Loads the plugin from the bundle at `path`, replacing the current one.
   * Errors are reported through `status` rather than thrown.
   */
  async load(path: string, classId: string | null, state: Uint8Array | null, name: string) {
    this.reference = { path, classId: classId ?? "", name };
    this.status = { type: "LOADING", name };
    this.colors = cachedNodeColors(path, name);
    this.changed();

    let plugin: VstPlugin;
    try {
      plugin = await VstPlugin.load(path, classId, state);
    }
    catch (err) {
      this.fail(errorMessage(err));
      return;
    }

    if (this.disposed) {
      // The node was removed while the plugin was loading.
      plugin.dispose();
      return;
    }

    const pluginKind: VstNodeKind = plugin.isInstrument ? "instrument" : "effect";
    if (pluginKind != this.kind) {
      plugin.dispose();
      this.fail(`${plugin.pluginClass.name} turned out to be an ${pluginKind}, which this node can't host.`);
      return;
    }

    this.setBypass(false);
    this.input.connect(plugin.input);
    plugin.output.connect(this.output);

    this.reference = {
      path: plugin.path,
      classId: plugin.pluginClass.id,
      name: plugin.pluginClass.name
    };

    this.savedState = null;
    this.status = { type: "READY", plugin };
    this.syncExposed(plugin.parameters);

    this.unsubscribers.push(
      plugin.onParameterEdited((id, value) => this.handleEditorEdit(plugin, id, value)),

      plugin.onParametersChanged(async () => {
        this.syncExposed(await plugin.fetchParameters());
      }),

      plugin.onEditorResized(size => {
        this.editorSize = size;
        this.changed();
      }),

      plugin.onEditorFailed(message => {
        this.editorSize = null;
        this.editorError = message;
        this.changed();
      })
    );

    await this.showEditor(plugin);
  }

  /** Called when the user moves a control in the plugin's own editor. */
  private handleEditorEdit(plugin: VstPlugin, id: number, value: number) {
    const exposed = this.exposed.find(x => x.id == id);
    if (exposed) {
      exposed.value = value;
      this.changed();
      return;
    }

    const parameter = plugin.parameters.find(x => x.id == id);
    if (!parameter)
      return;

    const onLearned = this.onLearned;
    if (onLearned) {
      this.onLearned = null;
      this.expose({ ...parameter, value });
      onLearned(id);
      return;
    }

    this.lastMoved = { ...parameter, value };
    this.changed();
  }

  /** Embeds the editor of the plugin in the node. */
  private async showEditor(plugin: VstPlugin) {
    // Plugins loaded for offline renders are never seen by the user.
    if (plugin.isOffline)
      return;

    try {
      this.editorSize = await plugin.showEditor();
      this.editorError = null;
    }
    catch (err) {
      this.editorSize = null;
      this.editorError = errorMessage(err);
      this.changed();
      return;
    }

    this.changed();
    this.pickColors(plugin);
  }

  private async pickColors(plugin: VstPlugin) {
    const first = await this.captureColors(plugin);
    if (!first)
      return;

    this.applyColors(plugin, first);
    await sleep(COLOR_CONFIRM_DELAY_MS);

    const confirmed = await this.captureColors(plugin);
    if (confirmed && !sameNodeColors(confirmed, first)) {
      this.applyColors(plugin, confirmed);
    }
  }

  private async captureColors(plugin: VstPlugin): Promise<NodeColors | null> {
    const stillShown = () => !this.disposed && this.plugin == plugin && this.editorSize != null;
    let attempts = 0;

    while (stillShown()) {
      // While the window is hidden (e.g. minimized, or on another desktop), macOS
      // doesn't draw it, so we'd only capture an empty window.
      const onScreen = plugin.editorTopVisible && document.visibilityState == "visible";

      if (onScreen) {
        attempts++;

        const capture = await plugin.captureEditor().catch(() => null);
        if (capture && stillShown())
          return pickNodeColors(capture);
      }

      await sleep(attempts < COLOR_FAST_ATTEMPTS ? COLOR_POLL_MS : COLOR_SLOW_POLL_MS);
    }

    return null;
  }

  private applyColors(plugin: VstPlugin, colors: NodeColors) {
    this.colors = colors;
    cacheNodeColors(plugin.path, plugin.pluginClass.name, colors);
    this.changed();
  }

  private fail(reason: string) {
    this.status = { type: "UNAVAILABLE", reason };
    this.setBypass(true);
    this.changed();
  }

  /**
   * Effects that can't be loaded pass their input through, so that the rest
   * of the project still sounds as close to the original as possible.
   */
  private setBypass(bypass: boolean) {
    if (this.kind != "effect" || bypass == this.bypassed)
      return;

    if (bypass) {
      this.input.connect(this.output);
    }
    else {
      this.input.disconnect(this.output);
    }

    this.bypassed = bypass;
  }

  /** Updates the names and values of the exposed parameters from those of the plugin. */
  private syncExposed(parameters: PluginParameter[]) {
    for (const exposed of this.exposed) {
      const parameter = parameters.find(x => x.id == exposed.id);
      if (!parameter)
        continue;

      exposed.name = parameter.name;
      exposed.value = parameter.value;
    }

    this.changed();
  }

  /** Shows the parameter on the node, which allows other nodes to automate it. */
  expose(parameter: PluginParameter) {
    if (this.exposed.some(x => x.id == parameter.id))
      return;

    this.exposed.push({ id: parameter.id, name: parameter.name, value: parameter.value });
    this.parameters[vstParamHandleId(parameter.id)] = new Automatable(x => this.setParameter(parameter.id, x));

    if (this.lastMoved?.id == parameter.id) {
      this.lastMoved = null;
    }

    this.changed();
  }

  /** The inverse of `expose`. Connections to the parameter have to be removed separately. */
  unexpose(id: number) {
    this.exposed = this.exposed.filter(x => x.id != id);
    delete this.parameters[vstParamHandleId(id)];
    this.changed();
  }

  /**
   * Waits for the user to move a control in the plugin's editor, then exposes the
   * parameter behind it and calls `onLearned` with its ID. This lets the user
   * connect another node to a control by pointing at it.
   */
  learnFrom(onLearned: (parameterId: number) => void) {
    this.onLearned = onLearned;
    this.changed();
  }

  cancelLearning() {
    this.onLearned = null;
    this.changed();
  }

  /** Returns the `Automatable` of an exposed parameter. */
  automatable(id: number): Automatable | undefined {
    return this.parameters[vstParamHandleId(id)];
  }

  /**
   * Changes the value of a plugin parameter, where `value` is in the range of
   * [0.0; 1.0]. Prefer `editParameter` for changes made by the user, as this
   * doesn't notify subscribers (automation calls this many times per second).
   */
  setParameter(id: number, value: number) {
    const exposed = this.exposed.find(x => x.id == id);
    if (exposed) {
      exposed.value = value;
    }

    this.plugin?.setParameter(id, value);
  }

  /**
   * Changes the value of a plugin parameter because the user moved its slider.
   * Unlike `setParameter`, this applies the change right away (instead of at
   * the current point of the audio stream), and notifies subscribers.
   */
  editParameter(id: number, value: number) {
    const exposed = this.exposed.find(x => x.id == id);
    if (exposed) {
      exposed.value = value;
    }

    this.plugin?.editParameter(id, value);
    this.changed();
  }

  /** See `NodeData.waitForRenderedBlocks`. */
  async waitForRenderedBlocks(count: number) {
    await this.plugin?.waitForBlocks(count);
  }

  dispose() {
    this.disposed = true;
    this.unsubscribers.forEach(x => x());
    this.plugin?.dispose();
    this.input.dispose();
    this.output.dispose();
  }

  async serialize(): Promise<SerializedVstNode> {
    const state = this.plugin ? await this.plugin.getState() : this.savedState;

    return {
      r: this.reference ?? undefined,
      s: state ?? undefined,
      e: this.exposed.map(x => ({
        i: x.id,
        n: x.name,
        v: x.value,
        a: this.automatable(x.id)?.controlledBy
      }))
    };
  }

  async restore(serialized: SerializedVstNode) {
    for (const entry of serialized.e) {
      this.expose({ id: entry.i, name: entry.n, value: entry.v, units: "", stepCount: 0, defaultValue: 0 });
      this.automatable(entry.i)!.controlledBy = entry.a;
    }

    this.reference = serialized.r ?? null;
    this.savedState = serialized.s ?? null;

    if (!this.reference)
      return;

    if (!isTauri()) {
      this.fail("VST plugins only work in the desktop version of Vestige.");
      return;
    }

    await this.load(this.reference.path, this.reference.classId, this.savedState, this.reference.name);
  }
}

export function errorMessage(err: unknown) {
  // Errors returned by Tauri commands are plain strings.
  return err instanceof Error ? err.message : String(err);
}

/** Returns the status of `vst`, re-rendering the component whenever anything about `vst` changes. */
export function useVstStatus(vst: VstNodeState) {
  return useSyncExternalStore(
    listener => vst.subscribe(listener),
    () => vst.status
  );
}

/** Represents the data of a VST node, whether it's an instrument or an effect. */
interface VstNodeData {
  vst: VstNodeState;
}

/** Serializes VST nodes, which store their plugin's state along with their own. */
export abstract class VstNodeSerializer<T extends VstNodeData> implements NodeDataSerializer<T> {
  abstract type: string;
  abstract make(): T;

  serialize(data: T) {
    return data.vst.serialize();
  }

  async deserialize(serialized: SerializedVstNode) {
    const data = this.make();
    await data.vst.restore(serialized);
    return data;
  }
}
