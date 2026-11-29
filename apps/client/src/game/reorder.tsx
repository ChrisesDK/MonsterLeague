/**
 * Drag to reorder the team (owner): press and hold the ≡ handle in a card's corner and drag;
 * the card follows the finger, and the card under the finger slides quickly to the dragged
 * card's place, so every creature stays in sight and the team shows its order after the drop.
 * Moving on to another card slides the first one back and the new one over. Letting go swaps
 * the two (owner: dragging 5 onto 3 swaps 5 and 3, it doesn't shift 3 and 4 along). Any part
 * of the other card's place counts, not only its handle.
 *
 * Which card is under the finger is judged by the places the cards had when the drag began
 * (a card that slid away leaves its place empty; looking at what is under the finger would
 * slide it back and forth).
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
  /** Where each card's place was when the drag began (by place in the team). */
  slots: readonly { x: number; y: number; w: number; h: number }[];
  /** How far the finger moved since it pressed (px), so the card can follow it. */
  dx: number;
  dy: number;
}

export function useReorder(onSwap: (a: number, b: number) => void) {
  const [drag, setDrag] = useState<DragState | null>(null);
  const live = useRef<{
    from: number;
    over: number | null;
    x: number;
    y: number;
    slots: DragState['slots'];
  } | null>(null);
  const swap = useRef(onSwap);
  swap.current = onSwap;
  const stop = useRef<(() => void) | null>(null);
  useEffect(() => () => stop.current?.(), []);

  const begin = (index: number, e: ReactPointerEvent<HTMLElement>) => {
    e.preventDefault();
    e.stopPropagation();
    stop.current?.();
    const grid = e.currentTarget.closest('[data-reorder]')?.parentElement;
    const slots: { x: number; y: number; w: number; h: number }[] = [];
    grid?.querySelectorAll<HTMLElement>(':scope > [data-reorder]').forEach((el) => {
      const r = el.getBoundingClientRect();
      slots[Number(el.dataset.reorder)] = { x: r.left, y: r.top, w: r.width, h: r.height };
    });
    live.current = { from: index, over: null, x: e.clientX, y: e.clientY, slots };
    setDrag({ from: index, over: null, dx: 0, dy: 0, slots });
    const id = e.pointerId;
    const move = (ev: PointerEvent) => {
      const d = live.current;
      if (!d || ev.pointerId !== id) return;
      ev.preventDefault();
      const n = d.slots.findIndex(
        (r) =>
          r &&
          ev.clientX >= r.x &&
          ev.clientX < r.x + r.w &&
          ev.clientY >= r.y &&
          ev.clientY < r.y + r.h,
      );
      d.over = n >= 0 && n !== d.from ? n : null;
      setDrag({
        from: d.from,
        over: d.over,
        dx: ev.clientX - d.x,
        dy: ev.clientY - d.y,
        slots: d.slots,
      });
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

  /**
   * The class and style for the card at `index` while a drag is on: the dragged one follows
   * the finger, the one under it slides to the dragged one's place, the others stand (and
   * slide back when the finger moves on). When the drag ends every card drops these at once,
   * with no transition, so the swapped cards appear in their new places without a jump.
   */
  const cardProps = (index: number) => {
    if (!drag) return {};
    if (drag.from === index)
      return {
        className: 'dragging',
        style: { transform: `translate(${drag.dx}px, ${drag.dy}px) scale(1.04)` },
      };
    const a = drag.slots[drag.from];
    const b = drag.slots[index];
    if (drag.over === index && a && b)
      return {
        className: 'reorder-live drop-target',
        style: { transform: `translate(${a.x - b.x}px, ${a.y - b.y}px)` },
      };
    return { className: 'reorder-live' };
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
