/**
 * Small browser-side refresh coordinator.
 *
 * Dashboard refreshes are intentionally single-flight. Events arriving while a
 * refresh is running coalesce into one follow-up refresh; they never create a
 * queue of overlapping full dashboard requests. The runner owns its own
 * workspace/generation checks so a stale response cannot overwrite newer state.
 */
export function createRefreshCoordinator(run) {
  if (typeof run !== "function") throw new TypeError("refresh coordinator requires a runner");
  let inFlight = null;
  let queued = false;

  const request = () => {
    if (inFlight) {
      queued = true;
      return inFlight;
    }
    inFlight = Promise.resolve()
      .then(run)
      .finally(() => {
        inFlight = null;
        if (queued) {
          queued = false;
          void request();
        }
      });
    return inFlight;
  };

  return {
    request,
    get inFlight() { return inFlight; },
    get queued() { return queued; },
  };
}

/** High-frequency job logs/progress are not overview state. */
export function shouldRefreshForEvent(event) {
  const type = String(event?.type ?? "");
  return type !== "job.log" && type !== "job.progress" && type !== "training.telemetry";
}
