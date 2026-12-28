import { expect, it } from "vite-plus/test";

import { makeLatestSave } from "./latestSave";

it("a text that goes back to the saved one while another is on its way is saved too", async () => {
  const sent: Array<string> = [];
  const answers: Array<(isSaved: boolean) => void> = [];
  const save = makeLatestSave((text) => {
    sent.push(text);
    return new Promise((resolve) => answers.push(resolve));
  });

  const first = save("new", "old");
  const second = save("old", "old");
  await Promise.resolve();
  answers[0]!(true);
  expect(await first).toBe(true);
  await Promise.resolve();
  answers[1]!(true);
  expect(await second).toBe(true);
  expect(sent).toEqual(["new", "old"]);

  expect(await save("old", "old")).toBe(true);
  expect(sent).toHaveLength(2);
});
