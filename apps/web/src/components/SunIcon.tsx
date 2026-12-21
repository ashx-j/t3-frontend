import sunUrl from "~/assets/sky/sun-13.svg";
import sun2xUrl from "~/assets/sky/sun-13@2x.svg";
import { cn } from "~/lib/utils";

// Both files cover the same 13 px square, 1 cell per CSS pixel and 1 cell per screen pixel on 2x.
// The URLs are quoted because Vite inlines small SVGs as data URLs.
const SUN_MASK = {
  maskImage: `image-set(url("${sunUrl}") 1x, url("${sun2xUrl}") 2x)`,
  maskSize: "13px 13px",
  maskRepeat: "no-repeat",
  maskPosition: "center",
} as const;

/** The pixel sun at 13 px, centered in the element and painted with its background color. */
export function SunIcon(props: { readonly className?: string }) {
  return (
    <span aria-hidden className={cn("size-[13px] shrink-0", props.className)} style={SUN_MASK} />
  );
}
