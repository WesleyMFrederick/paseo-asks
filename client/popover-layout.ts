/**
 * Composer-pill popover layout. The host owns the bottom safe-area inset; the plugin owns scroll
 * and spacing (upstream Paseo #12088), so content past the bottom sheet's height cap scrolls.
 */
export function popoverLayout(compact: boolean) {
  return {
    // Hug short content, shrink to the host's bounded height when long.
    scroll: { flexGrow: 0, flexShrink: 1, minHeight: 0 },
    content: { padding: compact ? 12 : 16, gap: 8 },
  };
}
