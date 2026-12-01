// True while `onPlainClick` runs its action. The store emits the change synchronously during the
// action, so the flag applies only to that change.
let pushNextChange = false;

/**
 * Runs a collection action for a plain click on a filter link instead of following the link, so the
 * change counts as a customer change and sends an update event. The link still works without
 * JavaScript, and a click with a modifier key or another button goes to the link as usual.
 * The change pushes a history entry, like the link, so Back returns to the filtered results.
 */
export function onPlainClick(event: MouseEvent, action: () => void): void {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
    return;
  event.preventDefault();
  pushNextChange = true;
  try {
    action();
  } finally {
    pushNextChange = false;
  }
}

/** Returns true when the current collection change comes from `onPlainClick`, and clears the flag. */
export function takePushNextChange(): boolean {
  const push = pushNextChange;
  pushNextChange = false;
  return push;
}
