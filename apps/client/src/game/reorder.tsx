/**
 * Drag to reorder the team (owner): press and hold the ≡ handle in a card's corner and drag;
 * the card follows the finger, the card under the finger lights up, and letting go swaps the
 * two (owner: dragging 5 onto 3 swaps 5 and 3, it doesn't shift 3 and 4 along). Any part of
 * the other card counts, not only its handle.
 *
 * The moves and the release are followed on the window, not on the handle: when the team
 * changed order React moved the handle in the page, the browser let go of the pointer, and
 * the drag stopped working (or its highlight stayed). Nothing changes order until the drop.
 */
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import type { Translate } from '../i18n';

export interface DragState {
  /** The card being dragged (its place in the team). */
  from: number;
  /** The card under the finger, when another one. */
  over: number | null;
  /** How far the finger moved since it pressed (px), so the card can follow it. */
  dx: number;
  dy: number;
}

export function useReorder(onSwap: (a: number, b: number) => void) {
  const [drag, setDrag] = useState<DragState | null>(null);
  const live = useRef<{ from: number; over: number | null; x: number; y: number } | null>(null);
  const swap = useRef(onSwap);
  swap.current = onSwap;
  const stop = useRef<(() => void) | null>(null);
  useEffect(() => () => stop.current?.(), []);

  const begin = (index: number, e: ReactPointerEvent<HTMLElement>) => {
    e.preventDefault();
    e.stopPropagation();
    stop.current?.();
    live.current = { from: index, over: null, x: e.clientX, y: e.clientY };
    setDrag({ from: index, over: null, dx: 0, dy: 0 });
    const id = e.pointerId;
    const move = (ev: PointerEvent) => {
      const d = live.current;
      if (!d || ev.pointerId !== id) return;
      ev.preventDefault();
      // the dragged card lets the finger through (pointer-events: none), so this finds the
      // card under it
      const el = document
        .elementFromPoint(ev.clientX, ev.clientY)
        ?.closest<HTMLElement>('[data-reorder]');
      const n = el ? Number(el.dataset.reorder) : NaN;
      d.over = Number.isInteger(n) && n !== d.from ? n : null;
      setDrag({ from: d.from, over: d.over, dx: ev.clientX - d.x, dy: ev.clientY - d.y });
    };
    const up = (ev: PointerEvent) => {
      if (ev.pointerId !== id) return;
      const d = live.current;
      end();
      if (ev.type === 'pointerup' && d && d.over !== null) swap.current(d.from, d.over);
    };
    const end = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      live.current = null;
      stop.current = null;
      setDrag(null);
    };
    window.addEventListener('pointermove', move, { passive: false });
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    stop.current = end;
  };

  const handle = (index: number, t: Translate) => ({
    role: 'button' as const,
    tabIndex: -1,
    className: 'drag-handle',
    'data-testid': `drag-${index}`,
    'aria-label': t('team.drag'),
    onPointerDown: (e: ReactPointerEvent<HTMLElement>) => begin(index, e),
    onClick: (e: React.MouseEvent) => e.stopPropagation(),
  });

  /** The class and style for the card at `index` while a drag is on. */
  const cardProps = (index: number) => {
    if (!drag) return {};
    if (drag.from === index)
      return {
        className: 'dragging',
        style: { transform: `translate(${drag.dx}px, ${drag.dy}px) scale(1.04)` },
      };
    if (drag.over === index) return { className: 'drop-target' };
    return {};
  };
  return { drag, handle, cardProps };
}

/** The ≡ grip drawn in the handle. */
export function Grip() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden>
      <path
        d="M5 8h14M5 12h14M5 16h14"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      />
    </svg>
  );
}
