import React from "react";
import { RiClipboardLine, RiCollapseVerticalLine, RiDeleteBinLine, RiFileCopyLine, RiFileCopy2Line, RiScissorsLine } from "@remixicon/react";

import { MOD_KEY } from "../../environment";
import { clamp } from "../../util";
import { MenuAction, MenuActionList } from "./MenuActionList";

const MENU_WIDTH = 240; // pixels
const MENU_HEIGHT = 300; // pixels

/** The smallest distance between the menu and the edges of the window, in pixels. */
const WINDOW_MARGIN = 8;

/**
 * A context menu for the currently selected nodes.
 */
export function SelectionMenu({
  x, y, title, canEdit, canPaste,
  onCopy, onCut, onPaste, onDuplicate, onToggleCollapse, onDelete, onClose
}: {
  x: number,
  y: number,

  /** Describes what the menu applies to, e.g. the name of a node. */
  title: string,

  /** If `false`, actions that modify or copy the selection are disabled. */
  canEdit: boolean,

  /** If `false`, pasting is disabled. */
  canPaste: boolean,

  onCopy: () => void,
  onCut: () => void,
  onPaste: () => void,
  onDuplicate: () => void,
  onToggleCollapse: () => void,
  onDelete: () => void,
  onClose: () => void
}) {
  const groups: MenuAction[][] = [
    [
      {
        label: "Copy",
        icon: cls => <RiFileCopyLine className={cls}/>,
        shortcut: `${MOD_KEY}+C`,
        disabled: !canEdit,
        onChoose: onCopy
      },
      {
        label: "Cut",
        icon: cls => <RiScissorsLine className={cls}/>,
        shortcut: `${MOD_KEY}+X`,
        disabled: !canEdit,
        onChoose: onCut
      },
      {
        label: "Paste",
        icon: cls => <RiClipboardLine className={cls}/>,
        shortcut: `${MOD_KEY}+V`,
        disabled: !canPaste,
        onChoose: onPaste
      },
      {
        label: "Duplicate",
        icon: cls => <RiFileCopy2Line className={cls}/>,
        shortcut: "Shift+D",
        disabled: !canEdit,
        onChoose: onDuplicate
      }
    ],
    [
      {
        label: "Collapse / Expand",
        icon: cls => <RiCollapseVerticalLine className={cls}/>,
        shortcut: "H",
        onChoose: onToggleCollapse
      }
    ],
    [
      {
        label: "Delete",
        icon: cls => <RiDeleteBinLine className={cls}/>,
        shortcut: "Del",
        disabled: !canEdit,
        danger: true,
        onChoose: onDelete
      }
    ]
  ];

  const { clientWidth, clientHeight } = document.body;
  const left = clamp(x, WINDOW_MARGIN, clientWidth - MENU_WIDTH - WINDOW_MARGIN);
  const top = clamp(y, WINDOW_MARGIN, clientHeight - MENU_HEIGHT - WINDOW_MARGIN);

  function handleContextMenu(ev: React.MouseEvent<HTMLDivElement>) {
    ev.preventDefault();
    ev.stopPropagation();
  }

  function handleKeyDown(ev: React.KeyboardEvent<HTMLDivElement>) {
    if (ev.key == "Escape") {
      onClose();
    }
  }

  return (
    <div
      role="menu"
      style={{ top, left, width: MENU_WIDTH }}
      className="absolute z-50 text-sm bg-white rounded-box border border-gray-200 shadow-lg"
      onContextMenu={handleContextMenu}
      onMouseDownCapture={ev => ev.stopPropagation()}
      onKeyDown={handleKeyDown}
    >
      <div className="px-4 h-9 flex items-center border-b border-gray-200 text-xs font-semibold text-gray-500 truncate">
        {title}
      </div>

      <MenuActionList groups={groups} onChoose={onClose}/>
    </div>
  );
}
