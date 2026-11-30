/**
 * A large emblem for each creature type (owner: the arena pop-up's background shows the
 * arena's type in art). Original simple shapes on a 24 × 24 grid, drawn in the type colour.
 */
const EMBLEMS: Record<string, React.ReactNode> = {
  /** Folk: a house with a door, the everyday town. */
  folk: <path d="M3.5 11.5 12 4l8.5 7.5V20h-17Z M10 20v-5.5h4V20" />,
  /** Fire: a flame. */
  fire: (
    <path d="M12 2.5c1.2 3.6 6 5.8 6 11.5a6 6 0 0 1-12 0c0-3 1.7-5 3-6.8.2 2 1 3.2 2.2 3.5-.2-3.4.2-5.8.8-8.2Z" />
  ),
  /** Water: a drop over a wave. */
  water: (
    <path d="M12 3c2.8 3.8 5.5 7 5.5 10.2a5.5 5.5 0 0 1-11 0C6.5 10 9.2 6.8 12 3Z M3 20c1.5-1.2 3-1.2 4.5 0s3 1.2 4.5 0 3-1.2 4.5 0 3 1.2 4.5 0" />
  ),
  /** Grove: a leaf with its vein. */
  grove: <path d="M5 19C5 10.5 10.5 4.5 19.5 4.5 19.5 13.5 13.5 19 5 19Z M5 19l9.5-9.5" />,
  /** Stone: a cut rock. */
  stone: <path d="M4 17.5 7.5 8l6-3.5 6.5 5.5-2 9H7Z M7.5 8l4.5 4.5 8-2.5 M12 12.5 11 19" />,
  /** Storm: a lightning bolt. */
  storm: <path d="M13.5 2.5 5.5 13.5h6l-2 8 9-11.5h-6.2Z" />,
  /** Spirit: a wisp with two eyes. */
  spirit: (
    <path d="M12 3a7 7 0 0 1 7 7v10l-2.4-1.8-2.3 1.8-2.3-1.8-2.3 1.8-2.3-1.8L5 20V10a7 7 0 0 1 7-7Z M9.5 10.5h.01 M14.5 10.5h.01" />
  ),
  /** A mixed arena: a star. */
  mixed: <path d="m12 3 2.7 5.6 6.1.8-4.5 4.2 1.1 6.1L12 16.8l-5.4 2.9 1.1-6.1-4.5-4.2 6.1-.8Z" />,
};

export function TypeEmblem({ type, className }: { type: string | null; className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      className={className}
      fill="currentColor"
      fillOpacity={0.35}
      stroke="currentColor"
      strokeWidth={1.2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      data-emblem={type ?? 'mixed'}
    >
      {EMBLEMS[type ?? 'mixed'] ?? EMBLEMS.mixed}
    </svg>
  );
}
