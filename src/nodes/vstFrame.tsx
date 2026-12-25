import React, { RefObject, useEffect, useRef, useState } from "react";
import { useReactFlow } from "@xyflow/react";
import { RiAddLine, RiCloseLine, RiSearchLine } from "@remixicon/react";

import { NOTE_INPUT_HID_MAIN, SIGNAL_INPUT_HID_MAIN, SIGNAL_OUTPUT_HID } from "../graph";
import { EditorRect, PluginParameter, VstPlugin } from "../vst/plugin";
import { NodeColors } from "../vst/nodeColors";
import { ExposedParameter, useVstStatus, vstParamHandleId, VstNodeState } from "./vstBasis";

import { NodePort } from "../components/NodePort";
import { SliderField } from "../components/SliderField";
import { NodeRemoveButton, useNodeDisposer } from "../components/VestigeNodeBase";

/** The width of a VST node without an editor, in pixels. Equal to the width of other nodes. */
const NODE_WIDTH = 400;

/** The most parameters that are suggested at once while searching for one. */
const MAX_SUGGESTIONS = 6;

/** The data attribute that marks the area of a node an editor is drawn over. */
const EDITOR_ATTRIBUTE = "data-vst-editor";

/**
 * Returns the ID of the VST node whose editor is at the given point of the page,
 * if there is one.
 */
export function vstNodeAt(x: number, y: number) {
  const area = document
    .elementsFromPoint(x, y)
    .find(element => element.hasAttribute(EDITOR_ATTRIBUTE));

  return area?.getAttribute(EDITOR_ATTRIBUTE) ?? null;
}

/**
 * Renders a VST node. Once a plugin is loaded, the node is the plugin's own editor,
 * framed by a title bar and a footer for automated parameters, with the ports on
 * the edges of the title bar.
 */
export function VstNodeFrame({ id, vst, title }: {
  id: string,
  vst: VstNodeState,
  title: string
}) {
  const status = useVstStatus(vst);
  const plugin = vst.plugin;
  useNodeDisposer(id, () => vst.dispose());

  const editorArea = useRef<HTMLDivElement>(null);
  const editorSize = vst.editorSize;
  useEditorPlacement(plugin, editorArea, editorSize != null);

  // The node is exactly as wide as the editor, so that the plugin fills it.
  const width = editorSize?.width ?? NODE_WIDTH;
  const boxSizing = editorSize ? "content-box" : "border-box";

  const inputPort = vst.kind == "instrument"
    ? { handleId: NOTE_INPUT_HID_MAIN, type: "notes" as const, title: "the notes to play with the plugin" }
    : { handleId: SIGNAL_INPUT_HID_MAIN, type: "signal" as const, title: "the audio to process" };

  const outputTitle = vst.kind == "instrument"
    ? "the audio coming out of the plugin"
    : "the processed audio";

  let message: string | null = null;
  if (status.type == "LOADING") {
    message = `loading ${status.name}...`;
  }
  else if (status.type == "UNAVAILABLE") {
    message = status.reason;
  }
  else if (!editorSize) {
    message = vst.editorError ?? "loading the editor...";
  }

  return (
    <div
      className="vestige-node flex flex-col text-xs border border-solid border-gray-200 rounded-2xl bg-base-100 shadow-[0_7px_9px_0_rgba(0,0,0,0.02)]"
      style={{ width, boxSizing, ...surfaceStyle(vst.colors) }}
    >
      <NodePort nodeId={id} kind="input" align="center" {...inputPort}>
        <NodePort nodeId={id} handleId={SIGNAL_OUTPUT_HID} kind="output" type="signal" align="center" title={outputTitle}>
          <header className="flex items-center justify-between gap-4 h-12 pl-4 pr-3 border-b border-solid border-gray-200 rounded-t-2xl">
            <span className="font-semibold truncate">{vst.name ?? title}</span>

            <div className="flex items-center text-gray-400">
              <NodeRemoveButton id={id}/>
            </div>
          </header>
        </NodePort>
      </NodePort>

      { !editorSize ? <></> :
        // The plugin draws its editor on top of this element.
        <div
          ref={editorArea}
          className="nodrag nowheel bg-gray-100"
          style={{ width: editorSize.width, height: editorSize.height }}
          {...{ [EDITOR_ATTRIBUTE]: id }}
        />
      }

      { !message ? <></> :
        <div className="px-4 py-5 text-gray-500">{message}</div>
      }

      { !plugin ? <></> :
        <VstNodeFooter id={id} vst={vst} plugin={plugin} />
      }
    </div>
  );
}

function surfaceStyle(colors: NodeColors | null) {
  if (!colors)
    return {};

  const shade = (percent: number) => `color-mix(in oklab, ${colors.text} ${percent}%, ${colors.surface})`;

  return {
    color: colors.text,
    "--color-base-100": colors.surface,
    "--color-base-200": shade(8),
    "--color-base-300": shade(14),
    "--color-base-content": colors.text,
    "--color-gray-100": shade(8),
    "--color-gray-200": shade(14),
    "--color-gray-300": shade(24),
    "--color-gray-400": shade(45),
    "--color-gray-500": shade(58),
    "--color-gray-700": shade(80),
    "--color-gray-900": shade(95)
  } as React.CSSProperties;
}

function accentStyle(colors: NodeColors | null) {
  if (!colors?.accent || !colors.accentText)
    return {};

  return {
    "--color-primary": colors.accent,
    "--color-primary-content": colors.accentText
  } as React.CSSProperties;
}

function VstNodeFooter({ id, vst, plugin }: {
  id: string,
  vst: VstNodeState,
  plugin: VstPlugin
}) {
  const { setEdges } = useReactFlow();
  const parameterText = useParameterTexts(plugin, vst.exposed);

  function removeParameter(parameterId: number) {
    const handle = vstParamHandleId(parameterId);
    setEdges(edges => edges.filter(x => x.target != id || x.targetHandle != handle));
    vst.unexpose(parameterId);
  }

  const unexposed = plugin.parameters.filter(x => !vst.exposed.some(y => y.id == x.id));
  const lastMoved = vst.lastMoved;

  return (
    <footer
      className="flex flex-col gap-6 px-4 pt-5 pb-6 border-t border-solid border-gray-200 rounded-b-2xl"
      style={accentStyle(vst.colors)}
    >
      { !vst.isLearning ? <></> :
        <div className="flex items-center justify-between gap-4">
          <span className="font-semibold">Move the control in {plugin.pluginClass.name} you want to connect.</span>
          <button className="btn btn-sm" onClick={() => vst.cancelLearning()}>cancel</button>
        </div>
      }

      { vst.exposed.map(parameter => (
        <NodePort key={parameter.id}
          nodeId={id} handleId={vstParamHandleId(parameter.id)}
          kind="input" type="value"
        >
          <div className="flex gap-3 items-start">
            <div className="grow">
              <SliderField
                name={parameter.name}
                min={0} max={1} step={0.001}
                value={parameter.value}
                valueStringifier={x => parameterText(parameter.id, x)}
                onChange={x => vst.editParameter(parameter.id, x)}
                automatable={vst.automatable(parameter.id)}
                automatableDisplay={() => parameter.value}
              />
            </div>

            <button
              className="btn btn-ghost btn-xs btn-square"
              title={`stop showing ${parameter.name} here`}
              aria-label={`remove ${parameter.name}`}
              onClick={() => removeParameter(parameter.id)}
            >
              <RiCloseLine className="w-4 h-4" />
            </button>
          </div>
        </NodePort>
      )) }

      { unexposed.length == 0 ? <></> :
        <ParameterPicker
          plugin={plugin}
          parameters={unexposed}
          lastMoved={lastMoved}
          onChoose={x => vst.expose(x)}
        />
      }
    </footer>
  );
}

/**
 * Lets the user pick a parameter of a plugin to automate. The parameter the user
 * last moved in the plugin's editor is suggested right away, and the rest can be
 * searched by name.
 */
function ParameterPicker({ plugin, parameters, lastMoved, onChoose }: {
  plugin: VstPlugin,
  parameters: PluginParameter[],
  lastMoved: PluginParameter | null,
  onChoose: (parameter: PluginParameter) => void
}) {
  const [query, setQuery] = useState("");
  const [focused, setFocused] = useState(false);

  // While searching, the results float below the search box, over whatever is
  // below the node, so that the node doesn't change its size.
  const normalizedQuery = query.trim().toLowerCase();
  const results = !focused ? [] : parameters
    .filter(x => x.id != lastMoved?.id && x.name.toLowerCase().includes(normalizedQuery))
    .slice(0, MAX_SUGGESTIONS);

  const open = results.length != 0;
  const values = useCurrentValueTexts(plugin, results.map(x => x.id));

  function choose(parameter: PluginParameter) {
    onChoose(parameter);
    setQuery("");
  }

  function handleKeyDown(ev: React.KeyboardEvent<HTMLInputElement>) {
    if (ev.key != "Enter")
      return;

    const first = results[0] ?? lastMoved;
    if (first) {
      choose(first);
    }
  }

  // The search box, the suggestion of the parameter that was just moved, and the
  // search results all look like one box. While the results are open, they take
  // over the bottom of the box, and its focus ring would only cover half of it.
  const boxShape = open
    ? "rounded-t-[var(--radius-field)]"
    : "rounded-[var(--radius-field)] focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-primary";

  return (
    // React Flow would treat clicks on the suggestions as the start of dragging
    // the node, so we opt out of that with "nodrag".
    <div className="nodrag relative w-full">
      <div className={`border border-solid border-primary ${boxShape}`}>
        <label className="input input-sm w-full border-0 bg-transparent shadow-none focus-within:outline-none">
          <RiSearchLine className="w-4 h-4 opacity-50" />
          <input
            type="search"
            className="grow"
            placeholder="automate a parameter..."
            aria-label="search for a parameter to automate"
            value={query}
            onChange={ev => setQuery(ev.target.value)}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            onKeyDown={handleKeyDown}
          />
        </label>

        { !lastMoved ? <></> :
          <ul className="menu menu-sm w-full p-1 border-t border-solid border-gray-200">
            <SuggestionRow parameter={lastMoved} detail="just moved" onChoose={choose} />
          </ul>
        }
      </div>

      { !open ? <></> :
        <ul className={`
          menu menu-sm absolute left-0 top-full -mt-px z-10 w-full p-1 bg-base-100
          border border-solid border-primary border-t-gray-200 rounded-b-[var(--radius-field)]
          shadow-[0_7px_9px_0_rgba(0,0,0,0.05)]
        `}>
          { results.map(x => <SuggestionRow key={x.id} parameter={x} detail={values.get(x.id)} onChoose={choose} />) }
        </ul>
      }
    </div>
  );
}

function SuggestionRow({ parameter, detail, onChoose }: {
  parameter: PluginParameter,

  /** Muted text shown on the right, like the value of the parameter. */
  detail?: string,

  onChoose: (parameter: PluginParameter) => void
}) {
  return (
    <li>
      {/* We choose on mouse down, as the input loses focus (and hides the results) before a click. */}
      <a className="flex justify-between gap-4" onMouseDown={() => onChoose(parameter)}>
        <span className="flex items-center gap-2 truncate">
          <RiAddLine className="w-4 h-4 shrink-0" />
          {parameter.name}
        </span>

        { !detail ? <></> : <span className="text-gray-400 shrink-0">{detail}</span> }
      </a>
    </li>
  );
}

/**
 * Returns the current values of the parameters `ids`, formatted the way the
 * plugin would display them. The values are fetched whenever `ids` change, so
 * parameters only have values once they've been shown for a moment.
 */
function useCurrentValueTexts(plugin: VstPlugin, ids: number[]) {
  const [texts, setTexts] = useState(new Map<number, string>());
  const key = ids.join(",");

  useEffect(() => {
    if (ids.length == 0)
      return;

    let cancelled = false;

    plugin.currentValueTexts(ids).then(result => {
      if (!cancelled) {
        setTexts(result);
      }
    });

    return () => { cancelled = true; };
  }, [plugin, key]);

  return texts;
}

/**
 * Formats values of plugin parameters the way the plugin would. The text is
 * fetched from the plugin asynchronously, so a value only has text once it's
 * been shown for a moment.
 */
function useParameterTexts(plugin: VstPlugin | null, parameters: ExposedParameter[]) {
  const [texts, setTexts] = useState(new Map<number, { value: number, text: string }>());
  const key = parameters.map(x => `${x.id}=${x.value}`).join(",");

  useEffect(() => {
    if (!plugin)
      return;

    let cancelled = false;

    Promise.all(parameters.map(async x => ({
      id: x.id,
      value: x.value,
      text: await plugin.parameterText(x.id, x.value)
    }))).then(results => {
      if (cancelled)
        return;

      setTexts(new Map(results
        .filter(x => x.text != null)
        .map(x => [x.id, { value: x.value, text: x.text! }])
      ));
    });

    return () => { cancelled = true; };
  }, [plugin, key]);

  return (id: number, value: number) => {
    const cached = texts.get(id);
    return cached && Math.abs(cached.value - value) < 0.0005
      ? cached.text
      : `${Math.round(value * 100)}%`;
  };
}

/** Returns the part of `rect` that is also inside `bounds`. */
function intersect(rect: EditorRect, bounds: EditorRect): EditorRect {
  const x = Math.max(rect.x, bounds.x);
  const y = Math.max(rect.y, bounds.y);
  const right = Math.min(rect.x + rect.width, bounds.x + bounds.width);
  const bottom = Math.min(rect.y + rect.height, bounds.y + bounds.height);

  return { x, y, width: Math.max(0, right - x), height: Math.max(0, bottom - y) };
}

function toRect(rect: DOMRect): EditorRect {
  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
}

/**
 * The number of points along each side of an editor that we check for things
 * drawn over it. Menus are a few hundred pixels across, so they can't slip
 * between the points of even the largest editors.
 */
const COVER_CHECK_POINTS = 6;

// React Flow draws these over nodes on purpose
const SEE_THROUGH_OVERLAYS = ".react-flow__selection, .react-flow__nodesselection-rect";

/**
 * Returns `true` if something on the page (like a menu, a dialog, or another
 * node) is drawn over the visible part of `element`. We check a grid of points
 * that covers it, edges included.
 */
function findCovers(element: HTMLElement, visible: EditorRect): EditorRect[] {
  // Parts of nodes (like their title bars) can be thin enough to slip between the
  // points of the grid, so we don't rely on it for those.
  const covers = new Set<Element>(
    nodesAbove(element).filter(node => {
      const overlap = intersect(toRect(node.getBoundingClientRect()), visible);
      return overlap.width > 0 && overlap.height > 0;
    })
  );

  const inset = 2;
  const width = visible.width - inset * 2;
  const height = visible.height - inset * 2;

  for (let i = 0; i < COVER_CHECK_POINTS; i++) {
    for (let j = 0; j < COVER_CHECK_POINTS; j++) {
      const x = visible.x + inset + width * i / (COVER_CHECK_POINTS - 1);
      const y = visible.y + inset + height * j / (COVER_CHECK_POINTS - 1);

      const hit = document.elementFromPoint(x, y);
      if (!hit || element.contains(hit) || hit.contains(element))
        continue;

      if (hit.closest(SEE_THROUGH_OVERLAYS))
        continue;

      covers.add(outermostCover(hit, element));
    }
  }

  return [...covers].map(x => toRect(x.getBoundingClientRect()));
}

function nodesAbove(element: HTMLElement): HTMLElement[] {
  const node = element.closest<HTMLElement>(".react-flow__node");
  if (!node?.parentElement)
    return [];

  const nodes = [...node.parentElement.children]
    .filter((x): x is HTMLElement => x instanceof HTMLElement && x.classList.contains("react-flow__node"));

  // React Flow sets the z-index of each node directly on it.
  const zIndex = (x: HTMLElement) => Number(x.style.zIndex) || 0;
  const position = nodes.indexOf(node);

  return nodes.filter((other, i) =>
    zIndex(other) > zIndex(node) ||
    (zIndex(other) == zIndex(node) && i > position)
  );
}

function outermostCover(hit: Element, editor: HTMLElement) {
  let cover = hit;

  while (cover.parentElement && !cover.parentElement.contains(editor)) {
    const parent = cover.parentElement;

    // Popups are often positioned outside of their parents (like the submenus of
    // a menu), in which case the parent only covers part of what we're after.
    const clips = getComputedStyle(parent).overflow != "visible";
    if (!clips && !encloses(parent.getBoundingClientRect(), cover.getBoundingClientRect()))
      break;

    cover = parent;
  }

  return cover;
}

/** Returns `true` if `outer` contains all of `inner`. */
function encloses(outer: DOMRect, inner: DOMRect) {
  return inner.left >= outer.left
    && inner.top >= outer.top
    && inner.right <= outer.right
    && inner.bottom <= outer.bottom;
}

/** Keeps the embedded editor of `plugin` on top of `placeholder`. */
function useEditorPlacement(
  plugin: VstPlugin | null,
  placeholder: RefObject<HTMLDivElement | null>,
  active: boolean
) {
  useEffect(() => {
    if (!plugin || !active)
      return;

    let frameId = 0;
    let lastPlacement = "";

    function update() {
      frameId = requestAnimationFrame(update);

      const element = placeholder.current;
      if (!element)
        return;

      const frame = toRect(element.getBoundingClientRect());
      const graph = element.closest(".react-flow")?.getBoundingClientRect();
      const clip = graph ? intersect(frame, toRect(graph)) : frame;
      const covers = clip.width > 0 && clip.height > 0 ? findCovers(element, clip) : [];

      // Nothing has to be sent while the node stays where it is.
      const placement = JSON.stringify([frame, clip, covers, window.innerHeight]);
      if (placement == lastPlacement)
        return;

      lastPlacement = placement;
      plugin!.placeEditor(frame, clip, covers);
    }

    update();

    return () => {
      cancelAnimationFrame(frameId);

      // Nothing keeps the editor where it is once we stop updating it.
      const nowhere = { x: 0, y: 0, width: 0, height: 0 };
      plugin.placeEditor(nowhere, nowhere, []);
    };
  }, [plugin, active]);
}
