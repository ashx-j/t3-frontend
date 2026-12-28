import { expect, it } from "vite-plus/test";

import { useUiStateStore } from "../uiStateStore";
import { takeVmVisit } from "./threadVisits";

it("keeps a cloud thread read or unread as its VM had it, in either order", () => {
  const endedAt = "2026-01-01T02:00:00.000Z";
  const read = "2026-01-01T02:05:00.000Z";
  const markedUnread = "2026-01-01T01:59:59.999Z";
  const visit = () => useUiStateStore.getState().threadLastVisitedAtById["vm:thread"];

  takeVmVisit("vm:thread", read, endedAt);
  takeVmVisit("vm:thread", markedUnread, endedAt);
  expect(visit()).toBe(markedUnread);

  takeVmVisit("vm:thread", read, endedAt);
  expect(visit()).toBe(read);
});
