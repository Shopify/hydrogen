import type * as StandardEvents from "../../../vendor/standard-events";
import { importStandardEventsFromCDN } from "./standard-events";

// One shared load for all Standard Events senders, so the events keep their order.
let loaded: typeof StandardEvents | undefined;
let loading: Promise<typeof StandardEvents> | undefined;

/**
 * Loads Shopify's Standard Events module once. After a failed load, the next call loads it again.
 *
 * @internal
 */
export function loadStandardEvents(): Promise<typeof StandardEvents> {
  return (loading ??= importStandardEventsFromCDN().then(
    (module) => (loaded = module),
    (error: unknown) => {
      loading = undefined;
      throw error;
    },
  ));
}

/**
 * Calls `run` with the Standard Events module: right away when the module is loaded, or after it
 * loads. Calls `onError` when the module can't load. `run` must not throw.
 *
 * @internal
 */
export function withStandardEvents(
  run: (module: typeof StandardEvents) => void,
  onError: (error: unknown) => void,
): void {
  if (loaded) run(loaded);
  else loadStandardEvents().then(run, onError);
}
