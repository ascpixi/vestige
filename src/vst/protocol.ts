// Types and constants shared between the main thread, the VST worker and the VST
// audio worklet processor. Each of these runs in a different global scope, so this
// file must only contain declarations that don't depend on any of them.

/**
 * The number of frames in each block of audio sent to a plugin. Has to be a
 * multiple of 128 (the number of frames Web Audio processes at a time).
 */
export const BLOCK_SIZE = 512;

/**
 * How far behind its input the output of a plugin lags when playing in real-time,
 * in frames. This gives blocks time to travel to the plugin and back.
 */
export const REALTIME_LATENCY = 4 * BLOCK_SIZE;

/** The name the VST audio worklet processor is registered under. */
export const PROCESSOR_NAME = "vestige-vst";

/** The kinds of events that can be sent to a plugin, as understood by the native audio bridge. */
export const PLUGIN_EVENT = {
    NOTE_ON: 0,
    NOTE_OFF: 1,
    PARAMETER: 2
} as const;

export type PluginEventKind = typeof PLUGIN_EVENT[keyof typeof PLUGIN_EVENT];

/** An event that should happen at `time` seconds, as measured by the audio context. */
export interface TimedPluginEvent {
    kind: PluginEventKind;
    time: number;

    /** The MIDI pitch of the note, or the ID of the parameter. */
    id: number;

    /** The velocity of the note, or the normalized value of the parameter. */
    value: number;
}

/** An event that should happen `offset` frames into a block. */
export interface BlockEvent {
    kind: PluginEventKind;
    offset: number;
    id: number;
    value: number;
}

/** A block of audio for a plugin to process. */
export interface Block {
    frames: number;
    events: BlockEvent[];

    /** The left channel of the audio, followed by the right one. */
    audio: Float32Array;
}

/** The options passed to the VST audio worklet processor. */
export interface ProcessorOptions {
    /**
     * If `true`, the processor is part of an offline render, and only sends blocks
     * to the plugin once it receives an `eventsComplete` message.
     */
    offline: boolean;

    /**
     * If `false`, the processor starts out silent, without sending anything to the
     * plugin, until it receives a `streaming` message. Plugins in offline renders
     * always stream.
     */
    streaming: boolean;

    /** The number of frames in each block. Equal to `BLOCK_SIZE`. */
    blockSize: number;

    /** The number of frames the output lags behind the input. */
    latency: number;

    /**
     * If `true`, events are sent to the plugin `latency` frames early, so that their
     * effect can be heard at the right time. This only makes sense for instruments.
     */
    compensateLatency: boolean;
}

/** Messages that the main thread sends to the VST audio worklet processor. */
export type ProcessorMessage =
    { type: "bridge", port: MessagePort } |
    { type: "events", events: TimedPluginEvent[] } |
    { type: "eventsComplete" } |
    { type: "streaming", enabled: boolean } |
    { type: "dispose" };

/** Messages that the VST audio worklet processor sends back to the main thread. */
export type ProcessorNotification =
    { type: "processed", count: number };

/** The address and token of the native audio bridge. */
export interface BridgeInfo {
    port: number;
    token: string;
}

/** Messages that the main thread sends to the VST worker. */
export type WorkerMessage =
    { type: "connect", bridge: BridgeInfo } |
    { type: "open", instance: number, sampleRate: number, offline: boolean, port: MessagePort } |
    { type: "close", instance: number };
