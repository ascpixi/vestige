import React, { useEffect, useRef, useState } from "react";

import { MenuAction, MenuActionList } from "./MenuActionList";

/** Represents a single menu of a menubar. */
export interface MenuBarMenu {
  label: string;

  /** The actions of the menu. Groups are separated with a line. */
  groups: MenuAction[][];
}

/** Displays a row of drop-down menus, meant to be placed at the top of the window. */
export function MenuBar({ menus }: { menus: MenuBarMenu[] }) {
  const [openIndex, setOpenIndex] = useState<number | null>(null);
  const isOpen = openIndex != null;

  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRefs = useRef<(HTMLButtonElement | null)[]>([]);

  useEffect(() => {
    if (!isOpen)
      return;

    function handlePointerDown(ev: PointerEvent) {
      if (!rootRef.current?.contains(ev.target as Node)) {
        setOpenIndex(null);
      }
    }

    // The canvas stops some of these events from bubbling, so we have to capture them.
    window.addEventListener("pointerdown", handlePointerDown, true);
    return () => window.removeEventListener("pointerdown", handlePointerDown, true);
  }, [isOpen]);

  function openMenu(index: number) {
    setOpenIndex(index);

    // Safari doesn't focus buttons when they're clicked, and we wouldn't get any
    // keyboard events without this.
    triggerRefs.current[index]?.focus();
  }

  function handleTriggerClick(index: number) {
    if (openIndex == index) {
      setOpenIndex(null);
    }
    else {
      openMenu(index);
    }
  }

  function handleTriggerHover(index: number) {
    if (isOpen && openIndex != index) {
      openMenu(index);
    }
  }

  /** Moves focus by `step` enabled actions of the open menu. */
  function moveFocus(step: 1 | -1) {
    const actions = [...rootRef.current!.querySelectorAll<HTMLElement>("[role=menuitem]:enabled:not([aria-haspopup])")];
    if (actions.length == 0)
      return;

    const current = actions.findIndex(x => x == document.activeElement);
    const isAtStart = current <= 0;
    const next = step == -1 && isAtStart ? actions.length - 1 : (current + step) % actions.length;

    actions[next].focus();
  }

  function handleKeyDown(ev: React.KeyboardEvent<HTMLDivElement>) {
    if (openIndex == null)
      return;

    if (ev.key == "Escape") {
      triggerRefs.current[openIndex]?.focus();
      setOpenIndex(null);
    }
    else if (ev.key == "ArrowDown") {
      moveFocus(1);
    }
    else if (ev.key == "ArrowUp") {
      moveFocus(-1);
    }
    else if (ev.key == "ArrowRight") {
      openMenu((openIndex + 1) % menus.length);
    }
    else if (ev.key == "ArrowLeft") {
      openMenu((openIndex + menus.length - 1) % menus.length);
    }
    else {
      return;
    }

    ev.preventDefault();
    ev.stopPropagation();
  }

  return (
    <div
      ref={rootRef}
      role="menubar"
      className="flex items-center text-xs select-none"
      onKeyDown={handleKeyDown}
    >
      {
        menus.map((menu, i) => (
          <div key={menu.label} role="none" className="relative">
            <button
              ref={element => {
                triggerRefs.current[i] = element;
              }}
              role="menuitem"
              aria-haspopup="menu"
              aria-expanded={openIndex == i}
              onClick={() => handleTriggerClick(i)}
              onMouseEnter={() => handleTriggerHover(i)}
              className={`
                px-2.5 h-6 rounded-sm cursor-pointer
                ${openIndex == i ? "bg-gray-100" : "hover:bg-gray-100"}
              `}
            >
              {menu.label}
            </button>

            {
              openIndex != i ? <></> : (
                <div
                  role="menu"
                  aria-label={menu.label}
                  className="absolute top-full left-0 mt-2.5 z-50 w-60 text-sm bg-white rounded-box border border-gray-200 shadow-lg"
                >
                  <MenuActionList groups={menu.groups} onChoose={() => setOpenIndex(null)}/>
                </div>
              )
            }
          </div>
        ))
      }
    </div>
  );
}
