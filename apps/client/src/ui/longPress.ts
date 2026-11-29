/**
 * No long-press "right click" (owner: pressing and holding anywhere in a menu gave a little
 * vibration and nothing else). On Android the buzz comes from the browser starting a text
 * selection or its context menu; the game has no use for either outside text fields, so the
 * context menu is turned off here and selection in styles.css. Text fields (the feedback
 * form, a nickname) keep both, so text can still be pasted and edited.
 */
export function editable(target: EventTarget | null): boolean {
  const el = target as { closest?: (s: string) => unknown } | null;
  return !!el?.closest?.('input, textarea, select, [contenteditable="true"]');
}

if (typeof document !== 'undefined') {
  document.addEventListener('contextmenu', (e) => {
    if (!editable(e.target)) e.preventDefault();
  });
}
