import { useId } from "react";

// The colors are `--send-sky-*` in index.css.
export function SendButtonSkyArt() {
  const idPrefix = useId().replaceAll(":", "");
  const skyId = `${idPrefix}-send-sky`;
  const horizonId = `${idPrefix}-send-horizon`;
  const cloudId = `${idPrefix}-send-cloud`;

  return (
    <svg
      data-send-art="sky"
      className="h-full w-full"
      fill="none"
      preserveAspectRatio="none"
      viewBox="0 0 32 32"
      xmlns="http://www.w3.org/2000/svg"
    >
      <defs>
        <linearGradient
          id={skyId}
          x1="3.2"
          y1="34.25"
          x2="28.8"
          y2="-2.25"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0" style={{ stopColor: "var(--send-sky-low)" }} />
          <stop offset="0.48" style={{ stopColor: "var(--send-sky-mid)" }} />
          <stop offset="0.78" style={{ stopColor: "var(--send-sky-high)" }} />
        </linearGradient>
        <linearGradient id={horizonId} x1="0" y1="1" x2="0" y2="0">
          <stop offset="0" style={{ stopColor: "var(--send-sky-horizon)" }} />
          <stop offset="0.28" style={{ stopColor: "var(--send-sky-glow)", stopOpacity: 0.9 }} />
          <stop offset="0.58" style={{ stopColor: "var(--send-sky-glow)", stopOpacity: 0 }} />
        </linearGradient>
        <radialGradient
          id={cloudId}
          cx="0"
          cy="0"
          r="1"
          gradientUnits="userSpaceOnUse"
          gradientTransform="translate(7.04 13.44) scale(19.2 13.44)"
        >
          <stop offset="0" style={{ stopColor: "var(--send-sky-cloud)" }} />
          <stop offset="1" style={{ stopColor: "var(--send-sky-cloud)", stopOpacity: 0 }} />
        </radialGradient>
      </defs>
      <rect width="32" height="32" fill={`url(#${skyId})`} />
      <rect width="32" height="32" fill={`url(#${horizonId})`} />
      <rect width="32" height="32" fill={`url(#${cloudId})`} />
    </svg>
  );
}
