import type { ComponentChildren } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";
import { Icon } from "./ui.tsx";

/**
 * A dialog over the page. Escape, the close button and a click beside it all
 * close it. Selecting text and letting go beside it does not.
 */
export function Sheet({ open, onClose, labelledBy, closeLabel, class: klass, focus, heading, children }: {
  open: boolean;
  onClose: () => void;
  labelledBy: string;
  closeLabel: string;
  class?: string;
  /** What to focus on opening, if not the first control. */
  focus?: string;
  heading: ComponentChildren;
  children: ComponentChildren;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const pressedBeside = useRef(false);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    if (open && !dialog.open) {
      dialog.showModal();
      if (focus) dialog.querySelector<HTMLElement>(focus)?.focus();
    }
    if (!open && dialog.open) dialog.close();
  }, [open]);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    return () => dialog.close();
  }, []);
  return (
    <dialog
      ref={ref}
      class={klass ? `composer-dialog ${klass}` : "composer-dialog"}
      aria-labelledby={labelledBy}
      onClose={onClose}
      onPointerDown={(event) => { pressedBeside.current = event.target === event.currentTarget; }}
      onClick={(event) => {
        if (pressedBeside.current && event.target === event.currentTarget) event.currentTarget.close();
      }}
    >
      <div class="dialog-panel">
        <div class="dialog-head">
          {heading}
          <button type="button" class="btn btn-icon" aria-label={closeLabel} onClick={() => ref.current!.close()}>
            {Icon.x({ size: 16 })}
          </button>
        </div>
        {children}
      </div>
    </dialog>
  );
}
