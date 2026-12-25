import { useEffect, useState } from "react";
import { RiPauseFill, RiPlayFill, RiSkipBackFill } from "@remixicon/react";

import { clampDuration, DEFAULT_DURATION, formatTimecode, parseTimecode, PlaybackClock, timelineLength } from "../../transport";

import { EditableValue } from "../EditableValue";

/** The time between two updates of the displayed time, in milliseconds. */
const UPDATE_INTERVAL_MS = 1000 / 30;

/** The amount of time that the arrow keys move playback by, in seconds. */
const KEYBOARD_STEP = 1;

/**
 * Displays the current time of the composition, and allows the user to play, pause, and
 * move to a different time.
 */
export function TransportBar({ clock, playing, onTogglePlay, onSeek }: {
  /** The clock to display the time of. */
  clock: PlaybackClock,

  /** If `true`, the composition is currently being played. */
  playing: boolean,

  /** Invoked when the user wants to play or pause the composition. */
  onTogglePlay: () => void,

  /** Invoked when the user moves to a different time, in seconds. Should change the time of `clock`. */
  onSeek: (time: number) => void
}) {
  const [time, setTime] = useState(clock.time);
  const [duration, setDuration] = useState(DEFAULT_DURATION);

  // This is the same as `duration`, until playback goes past it.
  const [length, setLength] = useState(DEFAULT_DURATION);

  // The time under the thumb while the user is dragging it. We only seek after they let go, as
  // otherwise, every note along the way would get triggered.
  const [draggedTime, setDraggedTime] = useState<number | null>(null);
  const isDragging = draggedTime != null;

  function refresh() {
    setTime(clock.time);
    setLength(timelineLength(clock.time, duration));
  }

  useEffect(() => {
    // The length can't change while dragging, as the thumb would move away from the cursor.
    if (isDragging)
      return;

    refresh();

    if (!playing)
      return;

    const id = setInterval(refresh, UPDATE_INTERVAL_MS);
    return () => clearInterval(id);
  }, [clock, playing, isDragging, duration]);

  function seek(newTime: number) {
    onSeek(newTime);
    refresh();
  }

  function handlePointerDown(ev: React.PointerEvent<HTMLInputElement>) {
    if (ev.button != 0)
      return;

    ev.currentTarget.setPointerCapture(ev.pointerId);
    setDraggedTime(time);
  }

  function handleDragEnd() {
    if (draggedTime == null)
      return;

    seek(draggedTime);
    setDraggedTime(null);
  }

  function handleSliderChange(ev: React.ChangeEvent<HTMLInputElement>) {
    const newTime = ev.target.valueAsNumber;

    if (isDragging) {
      setDraggedTime(newTime);
    }
    else {
      seek(newTime);
    }
  }

  function handleSliderKeyDown(ev: React.KeyboardEvent<HTMLInputElement>) {
    if (ev.key == "ArrowLeft" || ev.key == "ArrowDown") {
      seek(time - KEYBOARD_STEP);
      ev.preventDefault();
    }
    else if (ev.key == "ArrowRight" || ev.key == "ArrowUp") {
      seek(time + KEYBOARD_STEP);
      ev.preventDefault();
    }
  }

  const displayedTime = draggedTime ?? time;

  return (
    <div
      role="group"
      aria-label="Playback"
      className="flex items-center w-96 max-w-full h-12 pl-2 pr-3 text-xs bg-white rounded-field border border-gray-300"
    >
      <button onClick={() => seek(0)}
        title="Back to start"
        className="btn btn-sm btn-square btn-ghost"
      >
        <RiSkipBackFill className="w-4 h-4"/>
      </button>

      <button onClick={onTogglePlay}
        title={playing ? "Pause" : "Play"}
        className="btn btn-sm btn-square btn-ghost"
      >
        { playing ? <RiPauseFill className="w-5 h-5"/> : <RiPlayFill className="w-5 h-5"/> }
      </button>

      <div className="w-20 mr-2 shrink-0 text-center [&_input]:w-full">
        <EditableValue
          display={`t=${displayedTime.toFixed(2)}`}
          editText={displayedTime.toFixed(2)}
          onCommit={seek}
          ariaLabel="Current time, in seconds"
        />
      </div>

      <input
        type="range"
        min={0} max={length} value={displayedTime} step="any"
        onChange={handleSliderChange}
        onKeyDown={handleSliderKeyDown}
        onPointerDown={handlePointerDown}
        onLostPointerCapture={handleDragEnd}
        className="range range-xs range-primary [--range-thumb-size:0.75rem] flex-1 min-w-0 cursor-pointer"
        aria-label="Seek"
        aria-valuetext={`${displayedTime.toFixed(2)} seconds`}
      />

      <div className="w-14 ml-2 shrink-0 text-right [&_input]:w-full">
        <EditableValue
          display={formatTimecode(length)}
          editText={formatTimecode(duration)}
          parse={parseTimecode}
          onCommit={x => setDuration(clampDuration(x))}
          ariaLabel="Duration, in minutes and seconds"
        />
      </div>
    </div>
  );
}
