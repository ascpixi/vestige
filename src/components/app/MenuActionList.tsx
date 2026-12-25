import React from "react";

/** Represents an entry of a menu that the user can choose. */
export interface MenuAction {
  label: string;
  icon: (className: string) => React.ReactNode;

  /** The keyboard shortcut that does the same thing as the action. */
  shortcut?: string;

  disabled?: boolean;
  danger?: boolean;
  onChoose: () => void;
}

/** Displays groups of menu actions, with a line between each group. */
export function MenuActionList({ groups, onChoose }: {
  groups: MenuAction[][],

  /** Invoked when the user chooses an action, after its own `onChoose`. */
  onChoose: () => void
}) {
  function handleChoose(action: MenuAction) {
    action.onChoose();
    onChoose();
  }

  return groups.map((group, i) => (
    <ul key={i} role="group" className={`menu menu-sm w-full ${i != 0 ? "border-t border-gray-100" : ""}`}>
      {
        group.map(action => (
          <li key={action.label} role="none" className={action.disabled ? "menu-disabled" : ""}>
            <button
              role="menuitem"
              disabled={action.disabled}
              onClick={() => handleChoose(action)}
              className={`flex items-center gap-2 ${action.danger && !action.disabled ? "text-error" : ""}`}
            >
              {action.icon("w-4 h-4 shrink-0")}
              <span className="grow text-left whitespace-nowrap">{action.label}</span>
              { !action.shortcut ? <></> : <kbd className="text-[0.7rem] opacity-50">{action.shortcut}</kbd> }
            </button>
          </li>
        ))
      }
    </ul>
  ));
}
