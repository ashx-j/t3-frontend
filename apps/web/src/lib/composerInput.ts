import { isElementOfAnyWindow } from "./ownerWindow";

/** Calls `onInput` when the user types, pastes, drops or picks a file for a composer of this document. */
export function subscribeComposerInput(view: Document, onInput: () => void): () => void {
  const listener = ({ target, type }: Event) => {
    // Files that land on the messages go into the composer.
    const area =
      type === "drop"
        ? "[data-chat-workspace-drop-target], [data-chat-composer-form]"
        : "[data-chat-composer-form]";
    if (isElementOfAnyWindow(target) && target.closest(area)) onInput();
  };
  const events = ["beforeinput", "paste", "drop", "change"] as const;
  // Captures, because the composer stops the paste of a picture.
  for (const event of events) view.addEventListener(event, listener, true);
  return () => {
    for (const event of events) view.removeEventListener(event, listener, true);
  };
}
