// Pure-code bare `>_<` Sokami brand mark matching the official Desktop/Android identity.

import type { SVGProps } from "react";

export interface SokamiLogoProps extends Omit<SVGProps<SVGSVGElement>, "viewBox" | "children"> {
  readonly title?: string;
}

export function SokamiLogo({ title, className, ...props }: SokamiLogoProps) {
  const paths = (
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
  if (title !== undefined && title !== "") {
    return (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox="60 288 904 434"
        role="img"
        aria-label={title}
        className={className}
        {...props}
      >
        {paths}
      </svg>
    );
  }
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="60 288 904 434"
      aria-hidden="true"
      className={className}
      {...props}
    >
      {paths}
    </svg>
  );
}
