// A worker that relays blocks of audio between VST audio worklet processors and
// the native audio bridge (see `src-tauri/src/vst/bridge.rs`). Audio worklets can't
// open WebSockets, and doing this on the main thread would make the audio stutter
// whenever the UI is busy.

import type { Block, BridgeInfo, WorkerMessage } from "./protocol";

/** The size of an encoded event, in bytes. */
const EVENT_SIZE = 16;

let bridge: BridgeInfo | null = null;
const streams = new Map<number, Stream>();

/** The audio stream of a single plugin instance. */
class Stream {
    private socket: WebSocket;
    private queue: ArrayBuffer[] = [];

    constructor(
        bridge: BridgeInfo,
        instance: number,
        sampleRate: number,
        offline: boolean,
        private port: MessagePort
    ) {
        const url = new URL(`ws://127.0.0.1:${bridge.port}/`);
        url.searchParams.set("token", bridge.token);
        url.searchParams.set("instance", instance.toString());
        url.searchParams.set("sampleRate", sampleRate.toString());
        url.searchParams.set("offline", offline ? "1" : "0");

        this.socket = new WebSocket(url);
        this.socket.binaryType = "arraybuffer";

        // Blocks that are sent before the connection is established have to wait.
        this.socket.onopen = () => {
            for (const message of this.queue) {
                this.socket.send(message);
            }

            this.queue = [];
        };

        this.socket.onmessage = (ev: MessageEvent<ArrayBuffer>) => {
            const audio = new Float32Array(ev.data);
            this.port.postMessage(audio, [audio.buffer]);
        };

        this.socket.onclose = (ev) => {
            if (!ev.wasClean) {
                console.error(`The audio stream of plugin instance ${instance} was interrupted.`, ev);
            }
        };

        this.port.onmessage = (ev: MessageEvent<Block>) => {
            const message = encodeBlock(ev.data);

            if (this.socket.readyState == WebSocket.OPEN) {
                this.socket.send(message);
            }
            else {
                this.queue.push(message);
            }
        };
    }

    close() {
        this.socket.close();
        this.port.close();
    }
}

/**
 * Encodes a block in the format the native audio bridge expects. The audio is
 * copied as-is, which assumes that we're running on a little-endian CPU - as
 * all platforms Vestige runs on are.
 */
function encodeBlock(block: Block) {
    const headerSize = 8 + block.events.length * EVENT_SIZE;
    const buffer = new ArrayBuffer(headerSize + block.audio.byteLength);
    const view = new DataView(buffer);

    view.setUint32(0, block.frames, true);
    view.setUint32(4, block.events.length, true);

    block.events.forEach((event, index) => {
        const offset = 8 + index * EVENT_SIZE;

        view.setUint32(offset, event.kind, true);
        view.setInt32(offset + 4, event.offset, true);
        view.setUint32(offset + 8, event.id, true);
        view.setFloat32(offset + 12, event.value, true);
    });

    new Float32Array(buffer, headerSize).set(block.audio);
    return buffer;
}

self.onmessage = (ev: MessageEvent<WorkerMessage>) => {
    const message = ev.data;

    switch (message.type) {
        case "connect": {
            bridge = message.bridge;
            break;
        }
        case "open": {
            if (!bridge) {
                console.error("Attempted to open an audio stream before connecting to the audio bridge.");
                message.port.close();
                return;
            }

            streams.get(message.instance)?.close();
            streams.set(message.instance, new Stream(
                bridge,
                message.instance,
                message.sampleRate,
                message.offline,
                message.port
            ));

            break;
        }
        case "close": {
            streams.get(message.instance)?.close();
            streams.delete(message.instance);
            break;
        }
    }
};
