import skyUrl from "~/assets/sky/sidebar-sky.jpg";
import sunUrl from "~/assets/sky/sun-19.svg";
import sun2xUrl from "~/assets/sky/sun-19@2x.svg";
import { cn } from "~/lib/utils";

// Mask stops that start fully opaque at `from`% and ease in and out to clear, so the fade shows no
// line where it starts or ends.
function fadeStops(from: number): string {
  return Array.from({ length: 9 }, (_, step) => {
    const t = step / 8;
    const alpha = 1 - t * t * (3 - 2 * t);
    return `rgb(0 0 0 / ${alpha.toFixed(3)}) ${from + t * (100 - from)}%`;
  }).join(", ");
}

export const SIDEBAR_SKY_MASK = `linear-gradient(to bottom, ${fadeStops(35)})`;

/** The sunset sky behind the sidebar header. It fades out downward. */
export function SidebarSky() {
  return (
    <div
      aria-hidden
      className="pointer-events-none absolute inset-x-0 top-0 z-0 h-24 select-none bg-cover bg-left"
      style={{ backgroundImage: `url("${skyUrl}")`, maskImage: SIDEBAR_SKY_MASK }}
    />
  );
}

// Both files cover the same 19 px square: 1 cell per CSS pixel, and 1 cell per screen pixel on 2x.
// The URLs are quoted because Vite inlines small SVGs as data URLs.
const SUN_STYLE = {
  maskImage: `image-set(url("${sunUrl}") 1x, url("${sun2xUrl}") 2x)`,
  maskSize: "19px 19px",
  maskRepeat: "no-repeat",
  maskPosition: "center",
} as const;

/** The pixel sun, painted in the surrounding text color. */
export function SidebarSun(props: { readonly className?: string }) {
  return (
    <span
      aria-hidden
      className={cn("size-[19px] shrink-0 bg-current", props.className)}
      style={SUN_STYLE}
    />
  );
}
