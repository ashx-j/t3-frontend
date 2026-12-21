import { useSyncExternalStore } from "react";

import { useClientSettings, useSidebarArtAllowed } from "../hooks/useSettings";
import { useRenderedAppearance } from "../hooks/useTheme";
import {
  backgroundImageCss,
  backgroundPositionCss,
  getChatBackgroundImages,
  shownChatBackground,
  shownSidebarCorner,
  subscribeChatBackgroundImages,
  type ChatBackgroundImages,
} from "./chatBackgroundImages";
import {
  chosenSidebarCorner,
  useChatBackgroundSettings,
  type SidebarCorner,
} from "./chatBackgroundSettings";

/** Each mode's own image. */
export function useChatBackgroundImages(): ChatBackgroundImages {
  return useSyncExternalStore(subscribeChatBackgroundImages, getChatBackgroundImages);
}

function useShownChatBackground() {
  return shownChatBackground(useChatBackgroundImages(), useRenderedAppearance());
}

/** Whether the sidebar shows the chat background, which replaces its own corner art. */
export function useChatBackdropBehindSidebar(): boolean {
  const { behindSidebar } = useChatBackgroundSettings();
  return useShownChatBackground() !== null && behindSidebar;
}

/** The corner the user picked, before the theme or the background can hide it. */
export function useChosenSidebarCorner(): SidebarCorner {
  const settings = useChatBackgroundSettings();
  const mode = useClientSettings((clientSettings) => clientSettings.environmentIdentificationMode);
  return chosenSidebarCorner(settings, mode);
}

/** What the top of the sidebar shows. */
export function useSidebarCorner(): SidebarCorner {
  const chosen = useChosenSidebarCorner();
  const artAllowed = useSidebarArtAllowed();
  const { behindSidebar } = useChatBackgroundSettings();
  const backgroundShown = useShownChatBackground() !== null;
  return shownSidebarCorner({
    corner: chosen === "artwork" && !artAllowed ? "none" : chosen,
    backgroundShown,
    behindSidebar,
  });
}

/**
 * Attributes for the sidebar wrapper while the chat background shows. `index.css` makes the chat's
 * surfaces and the sidebar translucent under them.
 */
export function useChatBackdropAttributes() {
  const image = useShownChatBackground();
  const { behindSidebar, centerBlur, blurPx } = useChatBackgroundSettings();
  if (image === null) return {};
  return {
    "data-chat-backdrop": behindSidebar ? "sidebar" : "chat",
    "data-center-blur": centerBlur && blurPx > 0 ? "" : undefined,
  };
}

/** The chat background image, fixed behind the whole app shell. */
export function ChatBackdrop() {
  const image = useShownChatBackground();
  if (image === null) return null;
  return (
    <div aria-hidden className="pointer-events-none fixed inset-0 -z-10 overflow-hidden">
      <ChatBackdropImage />
    </div>
  );
}

/** The chat background image at the Blur setting, covering its parent. */
export function ChatBackdropImage() {
  const image = useShownChatBackground();
  if (image === null) return null;
  return (
    <div
      className="absolute -inset-[calc(var(--chat-backdrop-blur)*2)] bg-cover blur-(--chat-backdrop-blur)"
      style={{
        backgroundImage: backgroundImageCss(image),
        backgroundPosition: backgroundPositionCss(image.position),
      }}
    />
  );
}
