"use client";

export function BrandEmblem({ size = 28 }: { size?: number }) {
  const height = Math.round((size * 28) / 36);
  return (
    <svg
      width={size}
      height={height}
      viewBox="0 0 36 28"
      fill="none"
      aria-hidden="true"
      className="cs-emblem"
    >
      <path
        className="cs-emblem-wedge"
        d="M2 24L32 5L34 24H2Z"
        fill="var(--shim-orange)"
        stroke="var(--wedge-stroke)"
        strokeWidth="2.5"
        strokeLinejoin="round"
      />
      <path
        d="M10 19H31M16 14.5H31.5M22 10H32"
        stroke="var(--wedge-stroke)"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function ShimmyAvatar({
  size = 44,
  decorative = false,
  className,
}: {
  size?: 36 | 44 | 64;
  decorative?: boolean;
  className?: string;
}) {
  const sizeClass =
    size === 36 ? "cs-shimmy-sm" : size === 64 ? "cs-shimmy-lg" : "cs-shimmy-md";
  return (
    <img
      src="/shimmy-lab.webp"
      width={size}
      height={size}
      alt={decorative ? "" : "Shimmy, the ShimShimma lab pup"}
      aria-hidden={decorative || undefined}
      className={`cs-shimmy-avatar ${sizeClass}${className ? ` ${className}` : ""}`}
    />
  );
}

export function ThemeToggleButton({
  theme,
  onToggle,
}: {
  theme: "light" | "dark";
  onToggle: () => void;
}) {
  const label = theme === "light" ? "Switch to dark theme" : "Switch to light theme";
  return (
    <button
      type="button"
      className="cs-icon-btn"
      onClick={onToggle}
      aria-label={label}
      title={label}
    >
      {theme === "light" ? (
        <svg width="15" height="15" viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <path
            d="M16.8 12.1A7 7 0 0 1 7.9 3.2a7 7 0 1 0 8.9 8.9Z"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      ) : (
        <svg width="15" height="15" viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <circle cx="10" cy="10" r="3.6" stroke="currentColor" strokeWidth="1.6" />
          <path
            d="M10 2.5V4.2M10 15.8V17.5M17.5 10H15.8M4.2 10H2.5M15.3 4.7L14.1 5.9M5.9 14.1L4.7 15.3M15.3 15.3L14.1 14.1M5.9 5.9L4.7 4.7"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
        </svg>
      )}
    </button>
  );
}
