import type { EnvironmentIdentificationMode } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  readLocalStorageValue,
  subscribeLocalStorageKey,
  useLocalStorage,
  writeLocalStorageValue,
} from "../hooks/useLocalStorage";

// Kept in this browser's storage, not client settings: the desktop app decodes client settings
// with its own schema and would drop these fields.
const STORAGE_KEY = "t3code:chat-background-settings:v1";

/** How much of the theme's canvas color covers the chat background image, in percent. */
export const MIN_CHAT_BACKGROUND_DIM = 30;
export const MAX_CHAT_BACKGROUND_DIM = 95;
export const MAX_CHAT_BACKGROUND_BLUR_PX = 40;

export const SidebarCorner = Schema.Literals(["artwork", "background", "none"]);
export type SidebarCorner = typeof SidebarCorner.Type;

const ChatBackgroundSettings = Schema.Struct({
  dim: Schema.Int.check(
    Schema.isBetween({ minimum: MIN_CHAT_BACKGROUND_DIM, maximum: MAX_CHAT_BACKGROUND_DIM }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed(70))),
  blurPx: Schema.Int.check(
    Schema.isBetween({ minimum: 0, maximum: MAX_CHAT_BACKGROUND_BLUR_PX }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed(0))),
  /** Blur only a lane behind the message column and the composer. */
  centerBlur: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** The whole sidebar shows the image through frosted glass. */
  behindSidebar: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** What the top of the sidebar shows. Null follows the client setting it replaced. */
  sidebarCorner: Schema.NullOr(SidebarCorner).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
});
export type ChatBackgroundSettings = typeof ChatBackgroundSettings.Type;

export const DEFAULT_CHAT_BACKGROUND_SETTINGS = Schema.decodeSync(ChatBackgroundSettings)({});

export function useChatBackgroundSettings(): ChatBackgroundSettings {
  return useLocalStorage(STORAGE_KEY, DEFAULT_CHAT_BACKGROUND_SETTINGS, ChatBackgroundSettings)[0];
}

export function updateChatBackgroundSettings(patch: Partial<ChatBackgroundSettings>): void {
  writeLocalStorageValue(
    STORAGE_KEY,
    (current) => ({ ...current, ...patch }),
    DEFAULT_CHAT_BACKGROUND_SETTINGS,
    ChatBackgroundSettings,
  );
}

/** The sidebar corner a user picked. Before they pick one, the sky shows unless they had hidden the channel art. */
export function chosenSidebarCorner(
  settings: Pick<ChatBackgroundSettings, "sidebarCorner">,
  environmentIdentificationMode: EnvironmentIdentificationMode,
): SidebarCorner {
  if (settings.sidebarCorner !== null) return settings.sidebarCorner;
  return environmentIdentificationMode === "pill" || environmentIdentificationMode === "none"
    ? "none"
    : "artwork";
}

/** Keeps the root's `--chat-backdrop-*` variables in step with the settings, in every window. */
export function startChatBackgroundVariables(): void {
  const root = document.documentElement;
  const apply = () => {
    const settings = readLocalStorageValue(
      STORAGE_KEY,
      DEFAULT_CHAT_BACKGROUND_SETTINGS,
      ChatBackgroundSettings,
    );
    // Center blur moves the blur from the whole image to the lane behind the message column.
    const blur = `${settings.blurPx}px`;
    root.style.setProperty("--chat-backdrop-dim", `${settings.dim}%`);
    root.style.setProperty("--chat-backdrop-blur", settings.centerBlur ? "0px" : blur);
    root.style.setProperty("--chat-backdrop-center-blur", settings.centerBlur ? blur : "0px");
  };
  apply();
  subscribeLocalStorageKey(STORAGE_KEY, apply);
}
