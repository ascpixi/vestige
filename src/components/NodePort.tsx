import { Connection, Edge, Handle, Position, useUpdateNodeInternals } from "@xyflow/react";
import { PropsWithChildren, useLayoutEffect, useRef, useState } from "react";

import { NOTE_INPUT_HID_PREFIX, SIGNAL_INPUT_HID_PREFIX, VALUE_INPUT_HID_PREFIX } from "../graph";
import { match } from "../util";

/**
 * Renders an input to or an output of a node, as represented by a React Flow handle.
 */
export function NodePort({ nodeId, kind, type, handleId, title, align, children }: PropsWithChildren<{
  nodeId: string,
  handleId: string,
  kind: "input" | "output",
  type: "value" | "signal" | "notes",

  /** Describes the port when it's hovered. Useful for ports without a visible label. */
  title?: string,

  /**
   * Where the handle is placed next to `children`. Defaults to `top`, which lines it
   * up with the first line of text.
   */
  align?: "top" | "center"
}>) {
  const updateNodeInternals = useUpdateNodeInternals();

  const selfRef = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState(FIRST_LINE_CENTER);

  if (selfRef.current) {
    updateNodeInternals(nodeId);
  }

  // The handle has to be placed after the children are laid out. This runs after
  // every render, but only causes another render when the handle has to move.
  useLayoutEffect(() => {
    const newTop = handleTop(selfRef.current, align ?? "top");

    if (newTop != top) {
      setTop(newTop);
      updateNodeInternals(nodeId);
    }
  });

  const handleClass = match(type, {
    "value": "handle-value",
    "signal": "handle-signal",
    "notes": "handle-notes"
  });

  function checkValidConnection(conn: Edge | Connection): boolean {
    const src = kind === "input" ? conn.sourceHandle : conn.targetHandle;

    const prefix = match(type, {
      "value": VALUE_INPUT_HID_PREFIX,
      "notes": NOTE_INPUT_HID_PREFIX,
      "signal": SIGNAL_INPUT_HID_PREFIX
    });

    return src?.startsWith(prefix) ?? false;
  }

  return (
    <>
      <div ref={selfRef}>{children}</div>
      
      <Handle id={handleId}
        type={kind === "input" ? "target" : "source"}
        position={kind === "input" ? Position.Left : Position.Right}
        className={handleClass}
        style={{ top }}
        isValidConnection={checkValidConnection}
        title={title}
      />
    </>
  );
}

/** The vertical center of the first line of text in a port, in pixels. */
const FIRST_LINE_CENTER = 8;

/**
 * Returns where the vertical center of a handle should be, for a port that wraps
 * `element`. React Flow centers handles on their `top` coordinate.
 */
function handleTop(element: HTMLDivElement | null, align: "top" | "center") {
  if (!element)
    return FIRST_LINE_CENTER;

  return align == "center"
    ? element.offsetTop + element.offsetHeight / 2
    : element.offsetTop + FIRST_LINE_CENTER;
}
