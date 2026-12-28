// The compact menu look. `Menu` and the context menu drawn outside React both read these.
const PANEL_MENU_POPUP_CLASS =
  "rounded-lg bg-(--panel-menu-surface) text-foreground shadow-(--panel-menu-shadow) outline-none [-webkit-app-region:no-drag] forced-colors:border";

const PANEL_MENU_WIDTH_CLASS = {
  root: "min-w-[min(12.5rem,calc(100vw-0.5rem))]",
  submenu: "min-w-32",
};

const PANEL_MENU_ROW_CLASS =
  "flex h-6.5 w-full cursor-default select-none items-center gap-2 rounded-md px-2 text-left font-sans text-[13px] leading-none outline-none pointer-coarse:h-11 pointer-coarse:gap-3 pointer-coarse:px-2.5 pointer-coarse:text-[15px] disabled:pointer-events-none disabled:opacity-40 data-disabled:pointer-events-none data-disabled:opacity-40 forced-colors:focus:outline-2 forced-colors:focus:outline-solid forced-colors:focus:-outline-offset-2";

const PANEL_MENU_ROW_TONE_CLASS = {
  default:
    "text-foreground focus:bg-(--panel-menu-highlight) aria-expanded:bg-(--panel-menu-highlight) data-highlighted:bg-(--panel-menu-highlight)",
  destructive:
    "text-destructive-foreground focus:bg-destructive/10 data-highlighted:bg-destructive/10",
};

const PANEL_MENU_ICON_CLASS = "size-3.5 shrink-0 pointer-coarse:size-4.5";

const PANEL_MENU_DETAIL_CLASS =
  "ms-auto shrink-0 ps-3 text-[11px] text-muted-foreground/75 tabular-nums pointer-coarse:text-[13px]";

const PANEL_MENU_SEPARATOR_CLASS =
  "mx-2 my-1 h-px bg-(--panel-menu-divider) forced-colors:bg-[GrayText]";

const PANEL_MENU_CARET_CLASS =
  "ms-auto h-2 w-[5px] shrink-0 text-muted-foreground/75 rtl:-scale-x-100";
const PANEL_MENU_CARET_VIEW_BOX = "0 0 5 8";
const PANEL_MENU_CARET_PATH =
  "M.5.9v6.2a.5.5 0 0 0 .8.4l3.4-3.1a.5.5 0 0 0 0-.8L1.3.5a.5.5 0 0 0-.8.4Z";

export {
  PANEL_MENU_CARET_CLASS,
  PANEL_MENU_CARET_PATH,
  PANEL_MENU_CARET_VIEW_BOX,
  PANEL_MENU_DETAIL_CLASS,
  PANEL_MENU_ICON_CLASS,
  PANEL_MENU_POPUP_CLASS,
  PANEL_MENU_ROW_CLASS,
  PANEL_MENU_ROW_TONE_CLASS,
  PANEL_MENU_SEPARATOR_CLASS,
  PANEL_MENU_WIDTH_CLASS,
};
