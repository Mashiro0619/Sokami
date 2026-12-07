// Canonical pure-code Sokami `>_<` brand mark matching `apps/desktop/build/icon.svg` and `tray-on-*.svg`.

import { cn } from "@sokami/ui-desktop/lib/utils";
import { type SVGProps, useId } from "react";

export interface SokamiLogoProps extends Omit<SVGProps<SVGSVGElement>, "viewBox" | "children"> {
  /** `"glyph"` renders the bare `currentColor` `>_<` mark (default); `"tile"` wraps it in the frameless porcelain squircle. */
  readonly variant?: "glyph" | "tile";
  /** Accessible title. Omit for decorative usage (`aria-hidden="true"`). */
  readonly title?: string;
}

export function SokamiLogo({ variant = "glyph", title, className, ...props }: SokamiLogoProps) {
  const idPrefix = useId();
  const hasTitle = title !== undefined && title !== "";
  const classes = cn("shrink-0 select-none", className);
  const viewBox = variant === "tile" ? "0 0 1024 1024" : "60 288 904 434";
  const bgId = `${idPrefix}-bg`;
  const inkId = `${idPrefix}-ink`;

  const content =
    variant === "tile" ? (
      <>
        <defs>
          <linearGradient id={bgId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#FCFCFD" />
            <stop offset="58%" stopColor="#F2F2F5" />
            <stop offset="100%" stopColor="#E5E5EC" />
          </linearGradient>
          <linearGradient id={inkId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#1E1E22" />
            <stop offset="100%" stopColor="#09090B" />
          </linearGradient>
        </defs>
        <path
          d="M 270.72 48 L 753.28 48 C 944.8192 48 976 79.1808 976 270.72 L 976 753.28 C 976 944.8192 944.8192 976 753.28 976 L 270.72 976 C 79.1808 976 48 944.8192 48 753.28 L 48 270.72 C 48 79.1808 79.1808 48 270.72 48 Z"
          fill={`url(#${bgId})`}
        />
        <g transform="translate(0, 6)" opacity="0.82">
          <path
            d="M 204 384 L 392 476 L 204 568 M 820 384 L 632 476 L 820 568"
            fill="none"
            stroke="#FFFFFF"
            strokeWidth="84"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <rect x="424" y="598" width="176" height="74" rx="37" fill="#FFFFFF" />
        </g>
        <path
          d="M 204 384 L 392 476 L 204 568 M 820 384 L 632 476 L 820 568"
          fill="none"
          stroke={`url(#${inkId})`}
          strokeWidth="84"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <rect x="424" y="598" width="176" height="74" rx="37" fill={`url(#${inkId})`} />
      </>
    ) : (
      <>
        <path
          d="M 122 352 L 362 470 L 122 588 M 902 352 L 662 470 L 902 588"
          fill="none"
          stroke="currentColor"
          strokeWidth="104"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <rect x="400" y="622" width="224" height="88" rx="44" fill="currentColor" />
      </>
    );

  if (hasTitle) {
    return (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox={viewBox}
        role="img"
        aria-label={title}
        className={classes}
        {...props}
      >
        {content}
      </svg>
    );
  }
  return (
    <svg xmlns="http://www.w3.org/2000/svg" viewBox={viewBox} aria-hidden="true" className={classes} {...props}>
      {content}
    </svg>
  );
}
