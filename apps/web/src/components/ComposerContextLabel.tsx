import type { ReactNode } from "react";

import { cn } from "../lib/utils";
import { THREAD_DETAILS_PANEL_LABEL_CLASS } from "./chat/threadDetailsPanelStyles";

export function ComposerContextLabel({
  children,
  displayMode = "toolbar",
  staysVisible = false,
}: {
  children: ReactNode;
  displayMode?: "toolbar" | "panel";
  /** For a text the user has to read before a send, also where the strip shows only icons. */
  staysVisible?: boolean;
}) {
  return (
    <span
      data-composer-label
      className={cn(
        "min-w-0",
        displayMode === "panel"
          ? "flex-1 overflow-x-clip overflow-y-visible text-left"
          : cn("max-w-[240px]", !staysVisible && "group-data-[compact]/composer-context:max-w-0"),
      )}
    >
      <span
        data-composer-label-motion
        className={cn(
          "block w-full min-w-0 truncate",
          THREAD_DETAILS_PANEL_LABEL_CLASS,
          displayMode === "toolbar" && "max-w-[240px]",
          displayMode === "toolbar" &&
            !staysVisible &&
            "transition-opacity duration-180 ease-drawer group-data-[compact]/composer-context:opacity-0 motion-reduce:transition-none",
        )}
      >
        {children}
      </span>
    </span>
  );
}
