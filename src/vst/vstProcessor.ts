// An audio worklet processor that streams audio through a VST plugin.
//
// The processor collects its input into blocks of `blockSize` frames, and sends
// each block (together with the events that fall into it) to the VST worker, which
// forwards it to the plugin. The processed blocks come back asynchronously, so the
// output lags `latency` frames behind the input.
//
// This file is loaded into the audio worklet scope on its own (and, by
// standardized-audio-context, as a classic script), so it must not import or
// export anything.

// For the same reason, types are referenced with `import()` types - type-only
// import statements would leave an empty `export {}` behind during development.
type Block = import("./protocol").Block;
type BlockEvent = import("./protocol").BlockEvent;
type PluginEventKind = import("./protocol").PluginEventKind;
type ProcessorMessage = import("./protocol").ProcessorMessage;
type ProcessorNotification = import("./protocol").ProcessorNotification;
type ProcessorOptions = import("./protocol").ProcessorOptions;

declare const sampleRate: number;
declare const currentFrame: number;
declare function registerProcessor(name: string, processor: unknown): void;

declare class AudioWorkletProcessor {
    readonly port: MessagePort;
}

interface PendingEvent {
    kind: PluginEventKind;
    frame: number;
    id: number;
    value: number;
}

interface PendingBlock {
    start: number;
    audio: Float32Array;
}

class VstProcessor extends AudioWorkletProcessor {
    private readonly options: ProcessorOptions;
    private bridge: MessagePort | null = null;
    private disposed = false;

    /** The block that's currently being filled with input. */
    private input: Float32Array;
    private inputLength = 0;
    private inputStart = 0;

    /** Blocks that are ready, but haven't been sent to the plugin yet. */
    private pendingBlocks: PendingBlock[] = [];

    /** Events that haven't been sent to the plugin yet. */
    private pendingEvents: PendingEvent[] = [];

    /** If `false`, more events may still arrive for the pending blocks. */
    private eventsComplete: boolean;

    /** Processed audio waiting to be played, each element being a block of planar audio. */
    private output: Float32Array[] = [];
    private outputOffset = 0;

    /** The number of frames that should have been played, but weren't processed in time. */
    private deficit = 0;

    private processedCount = 0;

    /** If `false`, the processor is silent, and doesn't send anything to the plugin. */
    private streaming: boolean;

    /** The number of blocks sent to the plugin that haven't come back yet. */
    private inFlight = 0;

    /** The number of blocks that will come back from the plugin, but should be thrown away. */
    private stale = 0;

    constructor({ processorOptions }: { processorOptions: ProcessorOptions }) {
        super();

        this.options = processorOptions;
        this.input = new Float32Array(this.options.blockSize * 2);
        this.eventsComplete = !this.options.offline;
        this.streaming = this.options.streaming;

        // The output starts with silence, which gives the first block time to be processed.
        this.output.push(new Float32Array(this.options.latency * 2));

        this.port.onmessage = (ev: MessageEvent<ProcessorMessage>) => this.handleMessage(ev.data);
    }

    process(inputs: Float32Array[][], outputs: Float32Array[][]) {
        if (this.disposed)
            return false;

        if (!this.streaming) {
            outputs[0].forEach(x => x.fill(0));
            return true;
        }

        this.capture(inputs[0]);
        this.play(outputs[0]);
        return true;
    }

    private handleMessage(message: ProcessorMessage) {
        switch (message.type) {
            case "bridge": {
                this.bridge = message.port;
                this.bridge.onmessage = (ev: MessageEvent<Float32Array>) => this.receive(ev.data);
                this.flush();
                break;
            }
            case "events": {
                for (const event of message.events) {
                    this.pendingEvents.push({
                        kind: event.kind,
                        frame: Math.round(event.time * sampleRate),
                        id: event.id,
                        value: event.value
                    });
                }

                break;
            }
            case "eventsComplete": {
                this.eventsComplete = true;
                this.flush();
                break;
            }
            case "streaming": {
                if (message.enabled && !this.streaming) {
                    this.restart();
                }

                this.streaming = message.enabled;
                break;
            }
            case "dispose": {
                this.disposed = true;
                this.bridge?.close();
                break;
            }
        }
    }

    /**
     * Starts streaming from scratch, as if the processor was just created. Blocks
     * that are still on their way back from the plugin belong to the audio from
     * before, so they're thrown away.
     */
    private restart() {
        this.inputLength = 0;
        this.pendingBlocks = [];
        this.output = [new Float32Array(this.options.latency * 2)];
        this.outputOffset = 0;
        this.deficit = 0;
        this.stale = this.inFlight;
    }

    /** Appends a render quantum of input to the current block. */
    private capture(channels: Float32Array[]) {
        const { blockSize } = this.options;

        // An input with no connections has no channels, and a mono input only has one.
        const left = channels[0];
        const right = channels[1] ?? left;
        const frames = left?.length ?? 128;

        if (this.inputLength == 0) {
            this.inputStart = currentFrame;
        }

        if (left) {
            this.input.set(left, this.inputLength);
            this.input.set(right, blockSize + this.inputLength);
        }

        this.inputLength += frames;
        if (this.inputLength < blockSize)
            return;

        this.pendingBlocks.push({ start: this.inputStart, audio: this.input });
        this.input = new Float32Array(blockSize * 2);
        this.inputLength = 0;

        this.flush();
    }

    /** Sends all pending blocks to the plugin, if we're allowed to. */
    private flush() {
        if (!this.bridge || !this.eventsComplete)
            return;

        for (const block of this.pendingBlocks) {
            const message: Block = {
                frames: this.options.blockSize,
                events: this.takeEvents(block.start),
                audio: block.audio
            };

            this.bridge.postMessage(message, [block.audio.buffer]);
            this.inFlight++;
        }

        this.pendingBlocks = [];
    }

    /**
     * Removes all events that should happen before the end of the block starting
     * at frame `start` from the pending events, and returns them. Events that are
     * late are moved to the start of the block.
     */
    private takeEvents(start: number): BlockEvent[] {
        const { blockSize, latency, compensateLatency } = this.options;
        const shift = compensateLatency ? latency : 0;

        const taken: BlockEvent[] = [];
        const remaining: PendingEvent[] = [];

        for (const event of this.pendingEvents) {
            const frame = event.frame - shift;

            if (frame >= start + blockSize) {
                remaining.push(event);
                continue;
            }

            taken.push({
                kind: event.kind,
                offset: Math.max(0, frame - start),
                id: event.id,
                value: event.value
            });
        }

        this.pendingEvents = remaining;

        // Plugins expect events to be sorted by their offset.
        return taken.sort((a, b) => a.offset - b.offset);
    }

    /** Called when the plugin finishes processing a block. */
    private receive(audio: Float32Array) {
        this.inFlight--;

        if (this.stale > 0) {
            this.stale--;
            return;
        }

        let block = audio;

        if (this.deficit > 0) {
            // Some of the frames in this block were supposed to be played already.
            // Skipping them keeps the latency from growing every time a block is late.
            const frames = block.length / 2;
            const skipped = Math.min(this.deficit, frames);
            this.deficit -= skipped;

            block = new Float32Array((frames - skipped) * 2);
            block.set(audio.subarray(skipped, frames));
            block.set(audio.subarray(frames + skipped), frames - skipped);
        }

        if (block.length != 0) {
            this.output.push(block);
        }

        this.processedCount++;

        if (this.options.offline) {
            const notification: ProcessorNotification = { type: "processed", count: this.processedCount };
            this.port.postMessage(notification);
        }
    }

    /** Fills a render quantum of output with processed audio. */
    private play(channels: Float32Array[]) {
        const left = channels[0];
        const right = channels[1];
        const frames = left.length;

        let written = 0;

        while (written < frames && this.output.length != 0) {
            const block = this.output[0];
            const blockFrames = block.length / 2;
            const count = Math.min(frames - written, blockFrames - this.outputOffset);

            left.set(block.subarray(this.outputOffset, this.outputOffset + count), written);
            right?.set(block.subarray(blockFrames + this.outputOffset, blockFrames + this.outputOffset + count), written);

            written += count;
            this.outputOffset += count;

            if (this.outputOffset == blockFrames) {
                this.output.shift();
                this.outputOffset = 0;
            }
        }

        if (written < frames) {
            left.fill(0, written);
            right?.fill(0, written);
            this.deficit += frames - written;
        }
    }
}

// This has to match `PROCESSOR_NAME` in protocol.ts.
registerProcessor("vestige-vst", VstProcessor);
