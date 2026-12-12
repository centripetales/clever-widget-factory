interface PositiveSumIconProps {
  className?: string;
}

// Positive sum: arrows radiating outward from a ring at the center to a ring at their tips.
// Drawn in currentColor so it takes the tile's text color.
export function PositiveSumIcon({ className }: PositiveSumIconProps) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 48 48"
      className={className}
      role="img"
      aria-label="Positive Sum"
    >
      <circle cx="24" cy="24" r="21" fill="none" stroke="currentColor" strokeWidth="2.5" />
      <circle cx="24" cy="24" r="4.5" fill="none" stroke="currentColor" strokeWidth="2.5" />
      <g fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M30.0 24.0L41.0 24.0M37.5 26.5L41.0 24.0L37.5 21.5" />
        <path d="M28.2 28.2L36.0 36.0M31.8 35.3L36.0 36.0L35.3 31.8" />
        <path d="M24.0 30.0L24.0 41.0M21.5 37.5L24.0 41.0L26.5 37.5" />
        <path d="M19.8 28.2L12.0 36.0M12.7 31.8L12.0 36.0L16.2 35.3" />
        <path d="M18.0 24.0L7.0 24.0M10.5 21.5L7.0 24.0L10.5 26.5" />
        <path d="M19.8 19.8L12.0 12.0M16.2 12.7L12.0 12.0L12.7 16.2" />
        <path d="M24.0 18.0L24.0 7.0M26.5 10.5L24.0 7.0L21.5 10.5" />
        <path d="M28.2 19.8L36.0 12.0M35.3 16.2L36.0 12.0L31.8 12.7" />
      </g>
    </svg>
  );
}
