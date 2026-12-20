type SearchPageOpenListener = (url: string) => void;

const listeners = new Set<SearchPageOpenListener>();

/**
 * Runs `listener` with the URL when a search from outside the search page, such as the header
 * search, opens the search page. The search page uses it to drop the drafts that the buyer did not
 * submit, so they do not hide or replace the new search. Returns a function that removes the
 * listener.
 */
export function onSearchPageOpen(listener: SearchPageOpenListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Tells the listeners of `onSearchPageOpen` that a search opens the search page at `url`. */
export function notifySearchPageOpen(url: string): void {
  for (const listener of listeners) listener(url);
}
