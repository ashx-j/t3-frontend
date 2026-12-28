/**
 * Saves the text of a field one after the other. Compares with the text on its way, because the saved
 * one is still the old one then, and going back to that would look like no change.
 */
export function makeLatestSave(send: (text: string) => Promise<boolean>) {
  let last: { readonly text: string; readonly done: Promise<boolean> } | null = null;
  /** Whether `text` is saved in the end. */
  return (text: string, saved: string): Promise<boolean> => {
    const before = last;
    if (text === (before ?? { text: saved }).text) return before?.done ?? Promise.resolve(true);
    const run = async () => {
      await before?.done;
      return send(text);
    };
    const mine = {
      text,
      done: run().finally(() => {
        if (last === mine) last = null;
      }),
    };
    last = mine;
    return mine.done;
  };
}
