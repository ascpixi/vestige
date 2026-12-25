// Types and constants shared by the main thread, the VST worker and the VST audio
// worklet processor. Each of these runs in a different global scope, so nothing in
// here can depend on any of them.

/**
 * The number of frames in each block of audio sent to a plugin. Must be a multiple
 * of 128, the number of frames Web Audio processes at a time.
 */
export const BLOCK_SIZE = 512;

/**
 * The number of frames the output of a real-time plugin lags behind its input,
 * giving blocks time to travel to the plugin and back.
 */
export const REALTIME_LATENCY = 4 * BLOCK_SIZE;

/** The name the VST audio worklet processor is registered under. */
export const PROCESSOR_NAME = "vestige-vst";

/** The kinds of events that can be sent to a plugin. */
// These have to match the native audio bridge.
export const PLUGIN_EVENT = {
    NOTE_ON: 0,
    NOTE_OFF: 1,
    PARAMETER: 2
} as const;

export type PluginEventKind = typeof PLUGIN_EVENT[keyof typeof PLUGIN_EVENT];

/** Represents a plugin event that happens at a given point in time. */
export interface TimedPluginEvent {
    kind: PluginEventKind;

    /** The time of the event, in seconds, as measured by the audio context. */
    time: number;

    /** The MIDI pitch of the note, or the ID of the parameter. */
    id: number;

    /** The velocity of the note, or the value of the parameter, in the range of [0.0; 1.0]. */
    value: number;
}

/** Represents a plugin event within a block. */
export interface BlockEvent {
    kind: PluginEventKind;

    /** The position of the event within the block, in frames. */
    offset: number;

    id: number;
    value: number;
}

/** Represents a block of audio for a plugin to process. */
export interface Block {
    frames: number;
    events: BlockEvent[];

    /** The audio of the block, as the left channel followed by the right one. */
    audio: Float32Array;
}

/** Represents the options passed to the VST audio worklet processor. */
export interface ProcessorOptions {
    /**
     * If `true`, the processor is part of an offline render, and only sends blocks
     * to the plugin once it receives an `eventsComplete` message.
     */
    offline: boolean;

    /**
     * If `false`, the processor starts out silent, without sending anything to the
     * plugin, until it receives a `streaming` message. Always `true` for offline renders.
     */
    streaming: boolean;

    /** The number of frames in each block. Equal to `BLOCK_SIZE`. */
    blockSize: number;

    /** The number of frames the output lags behind the input. */
    latency: number;

    /**
     * If `true`, events are sent to the plugin `latency` frames early, so that they're
     * heard on time. Only meant for instruments.
     */
    compensateLatency: boolean;
}

/** Represents a message from the main thread to the VST audio worklet processor. */
export type ProcessorMessage =
    { type: "bridge", port: MessagePort } |
    { type: "events", events: TimedPluginEvent[] } |
    { type: "eventsComplete" } |
    { type: "streaming", enabled: boolean } |
    { type: "dispose" };

/** Represents a message from the VST audio worklet processor back to the main thread. */
export type ProcessorNotification =
    { type: "processed", count: number };

/** Represents the port and token of the native audio bridge. */
export interface BridgeInfo {
    port: number;
    token: string;
}

/** Represents a message from the main thread to the VST worker. */
export type WorkerMessage =
    { type: "connect", bridge: BridgeInfo } |
    { type: "open", instance: number, sampleRate: number, offline: boolean, port: MessagePort } |
    { type: "close", instance: number };
