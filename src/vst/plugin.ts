import * as tone from "tone";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

import processorUrl from "./vstProcessor.ts?worker&url";
import VstWorker from "./vstWorker.ts?worker";

import { NoteEvent } from "../graph";
import {
    BLOCK_SIZE, PLUGIN_EVENT, PROCESSOR_NAME, REALTIME_LATENCY,
    BridgeInfo, ProcessorMessage, ProcessorNotification, ProcessorOptions, TimedPluginEvent, WorkerMessage
} from "./protocol";

/** The velocity that notes are played with, as Vestige notes don't have velocities. */
const NOTE_VELOCITY = 0.8;

/** A plugin installed on the system. */
export interface PluginEntry {
    /** The path to the `.vst3` bundle the plugin is in. */
    path: string;

    /** Identifies the plugin among others in the same bundle. */
    classId: string;

    name: string;
    kind: "instrument" | "effect";
}

/** Describes a plugin class contained in a bundle. */
export interface PluginClass {
    id: string;
    name: string;
    vendor: string;
    version: string;
    subCategories: string;
}

/** An automatable parameter of a plugin. */
export interface PluginParameter {
    id: number;
    name: string;
    units: string;

    /** The number of discrete steps the parameter has. `0` means that the parameter is continuous. */
    stepCount: number;

    /** The default value of the parameter, in the range of [0.0; 1.0]. */
    defaultValue: number;

    /** The current value of the parameter, in the range of [0.0; 1.0]. */
    value: number;
}

/** The size of a plugin's editor at a zoom level of 100%, in CSS pixels. */
export interface EditorSize {
    width: number;
    height: number;
}

/** Represents a small capture of a plugin's editor. */
export interface EditorCapture {
    width: number;
    height: number;

    /**
     * The pixels of the capture, row by row from the top, as 8-bit sRGB values with
     * premultiplied alpha, in RGBA order.
     */
    pixels: number[];
}

/** Represents a rectangle on the page, in CSS pixels. */
export interface EditorRect {
    x: number;
    y: number;
    width: number;
    height: number;
}

interface InstanceInfo {
    id: number;
    path: string;
    class: PluginClass;
    instrument: boolean;
    parameters: PluginParameter[];
}

interface ParameterEdited {
    instance: number;
    id: number;
    value: number;
}

let pluginsPromise: Promise<PluginEntry[]> | null = null;

/**
 * Returns all VST3 plugins installed on the system. Plugins that weren't seen
 * before have to be scanned first, which can take a while, so the result is
 * remembered for the rest of the session.
 */
export function findPlugins() {
    pluginsPromise ??= invoke<PluginEntry[]>("vst_find_plugins");
    return pluginsPromise;
}

/** Plugins that process audio in real-time, as opposed to ones in offline renders. */
const realtimePlugins = new Set<VstPlugin>();

/** Whether real-time plugins should currently be streaming audio. See `setPluginsStreaming`. */
let streaming = false;

/**
 * Starts or stops streaming audio through all real-time plugins. Plugins can't
 * be heard while Vestige is stopped, so streaming them then would only waste
 * processing time.
 */
export function setPluginsStreaming(enabled: boolean) {
    streaming = enabled;

    for (const plugin of realtimePlugins) {
        plugin.setStreaming(enabled);
    }
}

let workerPromise: Promise<Worker> | null = null;

/**
 * Returns the worker that relays audio between plugins and their worklets,
 * starting it if it isn't running yet.
 */
function getWorker() {
    workerPromise ??= (async () => {
        const worker = new VstWorker();
        const bridge = await invoke<BridgeInfo>("vst_bridge");

        postToWorker(worker, { type: "connect", bridge });
        return worker;
    })();

    return workerPromise;
}

function postToWorker(worker: Worker, message: WorkerMessage, transfer: Transferable[] = []) {
    worker.postMessage(message, transfer);
}

/** Contexts that the VST processor module has been added to. */
const contextsWithProcessor = new WeakMap<tone.BaseContext, Promise<void>>();

function addProcessorModule(context: tone.BaseContext) {
    let promise = contextsWithProcessor.get(context);

    if (!promise) {
        // We can't use `context.addAudioWorkletModule`, as Tone.js only allows
        // one module to be added to each context that way.
        promise = context.rawContext.audioWorklet!.addModule(processorUrl);
        contextsWithProcessor.set(context, promise);
    }

    return promise;
}

/**
 * A VST3 plugin, loaded by the native side of Vestige, that audio can be routed
 * through via the `input` and `output` nodes. Only available in the desktop app.
 */
export class VstPlugin {
    /** The node to connect audio that the plugin should process to. */
    readonly input: tone.Gain;

    /** The node that outputs the audio the plugin produces. */
    readonly output: tone.Gain;

    /**
     * If `true`, the top edge of the editor is visible, with nothing on the page drawn
     * over the editor. Updated by `placeEditor`.
     */
    editorTopVisible = false;

    private disposed = false;
    private processedCount = 0;
    private placingEditor = false;
    private nextPlacement: { frame: EditorRect, clip: EditorRect, covers: EditorRect[] } | null = null;
    private processedWaiters: { count: number, resolve: () => void }[] = [];
    private editorFailedHandlers = new Set<(message: string) => void>();

    private constructor(
        private info: InstanceInfo,
        private context: tone.BaseContext,
        private node: AudioWorkletNode,
        private offline: boolean
    ) {
        // Tone.js switches its global context during offline renders, so we have
        // to be explicit about which one these belong to.
        this.input = new tone.Gain({ context });
        this.output = new tone.Gain({ context });

        node.port.onmessage = (ev: MessageEvent<ProcessorNotification>) => {
            if (ev.data.type == "processed") {
                this.onProcessed(ev.data.count);
            }
        };

        tone.connect(this.input, node);
        tone.connect(node, this.output);
    }

    /**
     * Loads the plugin from the bundle at `path`. Plugins are created in the current
     * Tone.js context, which may be an offline one.
     *
     * @param classId Selects a plugin in a bundle that contains more than one.
     * @param state The state to restore, as previously returned by `getState`.
     */
    static async load(path: string, classId: string | null, state: Uint8Array | null) {
        // We have to grab the context right away, as Tone.js may switch it while we wait.
        const context = tone.getContext();
        const offline = context instanceof tone.OfflineContext;

        const worker = await getWorker();
        const info = await invoke<InstanceInfo>("vst_load", { path, classId });

        try {
            if (state) {
                await invoke("vst_set_state", state, {
                    headers: { "vst-instance": info.id.toString() }
                });
            }

            await invoke("vst_activate", {
                instance: info.id,
                sampleRate: context.sampleRate,
                offline
            });

            await addProcessorModule(context);

            const processorOptions: ProcessorOptions = {
                offline,
                streaming: offline || streaming,
                blockSize: BLOCK_SIZE,
                latency: offline ? BLOCK_SIZE : REALTIME_LATENCY,
                compensateLatency: info.instrument
            };

            const node = context.createAudioWorkletNode(PROCESSOR_NAME, {
                numberOfInputs: 1,
                numberOfOutputs: 1,
                outputChannelCount: [2],
                channelCount: 2,
                channelCountMode: "explicit",
                processorOptions
            });

            // The processor and the worker talk to each other directly, so that the
            // main thread doesn't have to relay any audio.
            const channel = new MessageChannel();
            postToProcessor(node, { type: "bridge", port: channel.port1 }, [channel.port1]);

            postToWorker(worker, {
                type: "open",
                instance: info.id,
                sampleRate: context.sampleRate,
                offline,
                port: channel.port2
            }, [channel.port2]);

            const plugin = new VstPlugin(info, context, node, offline);
            if (!offline) {
                realtimePlugins.add(plugin);
            }

            return plugin;
        }
        catch (err) {
            await invoke("vst_unload", { instance: info.id });
            throw err;
        }
    }

    /** The plugin class that this plugin is an instance of. */
    get pluginClass() { return this.info.class; }

    /** The path to the bundle this plugin was loaded from. */
    get path() { return this.info.path; }

    /** `true` if the plugin generates audio from notes, and `false` if it processes audio. */
    get isInstrument() { return this.info.instrument; }

    /** `true` if the plugin was loaded for an offline render. */
    get isOffline() { return this.offline; }

    /** The automatable parameters of the plugin, as of when it was loaded. */
    get parameters() { return this.info.parameters; }

    /** Use `setPluginsStreaming` instead, which applies to all plugins. */
    setStreaming(enabled: boolean) {
        postToProcessor(this.node, { type: "streaming", enabled });
    }

    /** Plays or releases the given notes. */
    playNotes(events: NoteEvent[]) {
        const time = this.context.now();

        this.sendEvents(events.map(event => ({
            kind: event.type == "NOTE_ON" ? PLUGIN_EVENT.NOTE_ON : PLUGIN_EVENT.NOTE_OFF,
            time,
            id: event.pitch,
            value: NOTE_VELOCITY
        })));
    }

    /**
     * Changes the value of a parameter at the current point of the audio stream,
     * where `value` is in the range of [0.0; 1.0]. This is meant for automation -
     * changes made by the user should use `editParameter`.
     */
    setParameter(id: number, value: number) {
        this.sendEvents([{
            kind: PLUGIN_EVENT.PARAMETER,
            time: this.context.now(),
            id,
            value
        }]);
    }

    /**
     * Changes the value of a parameter right away, where `value` is in the range
     * of [0.0; 1.0]. Unlike `setParameter`, this works even while the plugin isn't
     * streaming audio.
     */
    editParameter(id: number, value: number) {
        if (this.disposed)
            return;

        invoke("vst_edit_parameter", { instance: this.info.id, id, value });
    }

    private sendEvents(events: TimedPluginEvent[]) {
        if (this.disposed)
            return;

        postToProcessor(this.node, { type: "events", events });
    }

    /** Fetches the current list of automatable parameters from the plugin. */
    async fetchParameters() {
        this.info.parameters = await invoke<PluginParameter[]>("vst_parameters", { instance: this.info.id });
        return this.info.parameters;
    }

    /**
     * Formats a value of a parameter the way the plugin itself would display it,
     * e.g. `-6.0 dB`. Returns `null` if the plugin can't do that.
     */
    async parameterText(id: number, value: number) {
        const text = await invoke<string | null>("vst_parameter_text", {
            instance: this.info.id,
            id,
            value
        });

        return this.withUnits(id, text);
    }

    /**
     * Returns the current values of the given parameters, formatted the way the
     * plugin would display them. Values the plugin can't format are shown as
     * percentages.
     */
    async currentValueTexts(ids: number[]) {
        const values = await invoke<{ id: number, value: number, text: string | null }[]>(
            "vst_parameter_values",
            { instance: this.info.id, ids }
        );

        return new Map(values.map(x => [
            x.id,
            this.withUnits(x.id, x.text) ?? `${Math.round(x.value * 100)}%`
        ]));
    }

    /** Appends the units of the parameter `id` to a formatted value of it, if it has units. */
    private withUnits(id: number, text: string | null) {
        const units = this.info.parameters.find(x => x.id == id)?.units;
        return text && units ? `${text} ${units}` : text;
    }

    /**
     * Calls `handler` every time the user changes a parameter in the editor of
     * the plugin. Returns a function that stops calling it.
     */
    onParameterEdited(handler: (id: number, value: number) => void) {
        const unlisten = listen<ParameterEdited>("vst-parameter-edited", ev => {
            if (ev.payload.instance == this.info.id) {
                handler(ev.payload.id, ev.payload.value);
            }
        });

        return () => { unlisten.then(x => x()); };
    }

    /**
     * Calls `handler` every time the plugin changes its parameters on its own,
     * e.g. when the user loads a preset. Returns a function that stops calling it.
     */
    onParametersChanged(handler: () => void) {
        const unlisten = listen<number>("vst-parameters-changed", ev => {
            if (ev.payload == this.info.id) {
                handler();
            }
        });

        return () => { unlisten.then(x => x()); };
    }

    /**
     * Embeds the plugin's own editor in the main window, returning its size. The
     * editor stays hidden until it's positioned with `placeEditor`.
     */
    showEditor() {
        return invoke<EditorSize>("vst_show_editor", { instance: this.info.id });
    }

    /**
     * Captures a small image of the editor. Returns `null` if the editor can't be
     * captured right now (e.g. because it's off-screen).
     */
    captureEditor() {
        return invoke<EditorCapture | null>("vst_capture_editor", { instance: this.info.id });
    }

    /**
     * Positions the editor over `frame`, showing only the `clip` part of it, minus the
     * `covers` - parts of the page that are drawn over the editor. All rectangles are in
     * CSS pixels, relative to the top-left corner of the page. Can be called as often as
     * needed.
     */
    placeEditor(frame: EditorRect, clip: EditorRect, covers: EditorRect[]) {
        this.nextPlacement = { frame, clip, covers };
        this.editorTopVisible = covers.length == 0
            && clip.width > 0
            && clip.height > 0
            && Math.abs(clip.y - frame.y) < 0.5;

        if (!this.placingEditor) {
            this.flushPlacement();
        }
    }

    private async flushPlacement() {
        this.placingEditor = true;

        while (this.nextPlacement && !this.disposed) {
            const placement = this.nextPlacement;
            this.nextPlacement = null;

            try {
                const placed = await invoke<boolean>("vst_place_editor", {
                    instance: this.info.id,
                    viewportHeight: window.innerHeight,
                    ...placement
                });

                // The editor couldn't be opened yet! We try again on the next frame,
                // unless it has been moved since.
                if (!placed) {
                    await new Promise(requestAnimationFrame);
                    this.nextPlacement ??= placement;
                }
            }
            catch (err) {
                console.error("Could not place the editor of a plugin.", err);

                for (const handler of this.editorFailedHandlers) {
                    handler(String(err));
                }
            }
        }

        this.placingEditor = false;
    }

    /**
     * Calls `handler` every time the plugin resizes its editor. Returns a function
     * that stops calling it.
     */
    onEditorResized(handler: (size: EditorSize) => void) {
        const unlisten = listen<EditorSize & { instance: number }>("vst-editor-resized", ev => {
            if (ev.payload.instance == this.info.id) {
                handler({ width: ev.payload.width, height: ev.payload.height });
            }
        });

        return () => { unlisten.then(x => x()); };
    }

    /**
     * Calls `handler` if the plugin fails to open its editor, which happens the first
     * time the editor is placed somewhere visible. The editor is closed afterwards.
     * Returns a function that stops calling it.
     */
    onEditorFailed(handler: (message: string) => void) {
        this.editorFailedHandlers.add(handler);
        return () => { this.editorFailedHandlers.delete(handler); };
    }

    /** Serializes the state of the plugin. The state can be restored by passing it to `load`. */
    async getState() {
        const state = await invoke<ArrayBuffer>("vst_get_state", { instance: this.info.id });
        return new Uint8Array(state);
    }

    /**
     * During an offline render, tells the plugin that all events have been sent,
     * and waits until it finishes processing `count` blocks. The render has to be
     * suspended while waiting, as the plugin can't keep up with it otherwise.
     */
    async waitForBlocks(count: number) {
        if (!this.offline)
            throw new Error("Only plugins in offline contexts can be waited for.");

        postToProcessor(this.node, { type: "eventsComplete" });

        if (this.processedCount >= count)
            return;

        await new Promise<void>(resolve => this.processedWaiters.push({ count, resolve }));
    }

    private onProcessed(count: number) {
        this.processedCount = count;

        const ready = this.processedWaiters.filter(x => x.count <= count);
        this.processedWaiters = this.processedWaiters.filter(x => x.count > count);
        ready.forEach(x => x.resolve());
    }

    /** Unloads the plugin. It can't be used after this. */
    dispose() {
        if (this.disposed)
            return;

        this.disposed = true;
        realtimePlugins.delete(this);

        postToProcessor(this.node, { type: "dispose" });
        this.node.disconnect();
        this.input.dispose();
        this.output.dispose();

        getWorker().then(worker => postToWorker(worker, { type: "close", instance: this.info.id }));
        invoke("vst_unload", { instance: this.info.id });
    }
}

function postToProcessor(node: AudioWorkletNode, message: ProcessorMessage, transfer: Transferable[] = []) {
    node.port.postMessage(message, transfer);
}
