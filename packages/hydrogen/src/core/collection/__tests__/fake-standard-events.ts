/** Mirrors a CDN event class: a bubbling event that carries the payload fields. */
function createFakeEvent(type: string) {
  return class FakeStandardEvent extends Event {
    constructor(payload: Record<string, unknown>) {
      super(type, { bubbles: true });
      Object.assign(this, payload);
    }
  };
}

/**
 * The collection and search events of a Standard Events module, for a mocked
 * `importStandardEventsFromCDN`. In a `vi.mock` factory, load it with `await import`.
 */
export const fakeStandardEvents = {
  CollectionViewEvent: createFakeEvent("shopify:collection:view"),
  CollectionUpdateEvent: createFakeEvent("shopify:collection:update"),
  SearchUpdateEvent: createFakeEvent("shopify:search:update"),
};
