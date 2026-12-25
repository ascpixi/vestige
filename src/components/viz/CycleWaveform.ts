import * as tone from "tone";
import { useRef } from "react";

import { Point } from "../../util";

import { useAnalyser } from "./AudioScope";
import { VIZ_COLORS } from "./VizCanvas";

/** The amount of columns a cycle is divided into. */
const COLUMN_COUNT = 512;

/** Signals with a peak lower than this aren't scaled up any further to fill the visualization. */
const MIN_PEAK = 0.25;

/**
 * Represents the waveform of a signal over a repeating cycle. New samples replace the ones that
 * were recorded at the same position of the previous cycle.
 */
export class CycleWaveform {
  /** The lowest sample of each column. */
  readonly lows = new Float32Array(COLUMN_COUNT);

  /** The highest sample of each column. */
  readonly highs = new Float32Array(COLUMN_COUNT);

  private lastColumn = -1;

  /**
   * Records the given samples.
   *
   * @param samples The samples to record.
   * @param start The position of the first sample since the start of the first cycle, in samples.
   * @param cycleLength The length of a single cycle, in samples.
   */
  record(samples: Float32Array, start: number, cycleLength: number) {
    samples.forEach((sample, i) => {
      const phase = ((start + i) / cycleLength) % 1;
      const column = Math.floor(phase * COLUMN_COUNT);

      if (column != this.lastColumn) {
        // We've just entered this column, so what it holds is from the previous cycle.
        this.lows[column] = sample;
        this.highs[column] = sample;
        this.lastColumn = column;
        return;
      }

      this.lows[column] = Math.min(this.lows[column], sample);
      this.highs[column] = Math.max(this.highs[column], sample);
    });
  }

  /** Removes everything that was recorded so far. */
  clear() {
    this.lows.fill(0);
    this.highs.fill(0);
    this.lastColumn = -1;
  }
}

/**
 * Records the audio coming out of `source`, aligned to a cycle of `cycleLength` seconds. The
 * returned function should be called on every frame, with the time since the start of playback
 * (in seconds), or `null` if nothing is playing.
 */
export function useCycleWaveform(source: tone.ToneAudioNode, cycleLength: number) {
  const maintainAnalyser = useAnalyser(source);
  const waveform = useRef(new CycleWaveform());
  const buffer = useRef<Float32Array<ArrayBuffer> | null>(null);
  const recordedLength = useRef(cycleLength);
  const lastFrame = useRef(0);

  function maintain(time: number | null) {
    const analyser = maintainAnalyser();
    if (!analyser || time == null)
      return waveform.current;

    const sampleRate = analyser.context.sampleRate;
    const frame = Math.round(time * sampleRate);

    const hasRestarted = frame < lastFrame.current;
    if (hasRestarted || recordedLength.current != cycleLength) {
      waveform.current.clear();
      recordedLength.current = cycleLength;
      lastFrame.current = frame;
    }

    buffer.current ??= new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(buffer.current);

    // The analyser always gives us the newest samples, and most of them were already there on the
    // previous frame.
    const newCount = Math.min(frame - lastFrame.current, buffer.current.length);
    const newSamples = buffer.current.subarray(buffer.current.length - newCount);

    waveform.current.record(newSamples, frame - newCount, cycleLength * sampleRate);
    lastFrame.current = frame;
    return waveform.current;
  }

  return maintain;
}

/** Draws the given waveform, stretched to the given size. */
export function drawCycleWaveform(
  ctx: CanvasRenderingContext2D,
  { lows, highs }: CycleWaveform,
  width: number,
  height: number
) {
  const peak = Math.max(MIN_PEAK, ...highs, ...lows.map(x => -x));

  function toPoint(sample: number, column: number): Point {
    return {
      x: column / (COLUMN_COUNT - 1) * width,
      y: (1 - sample / peak) * height / 2
    };
  }

  const top = Array.from(highs, toPoint);
  const bottom = Array.from(lows, toPoint).reverse();

  const outline = new Path2D();
  for (const point of [...top, ...bottom]) {
    outline.lineTo(point.x, point.y);
  }

  ctx.fillStyle = VIZ_COLORS.muted;
  ctx.fill(outline);
}
