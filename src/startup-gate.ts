/**
 * Per-host serialization of remote Claude Code *startup*.
 *
 * Claude Code refreshes its OAuth credentials when the access token has expired, and clears
 * `~/.claude/.credentials.json` when that refresh is rejected. Several remote `claude` processes
 * starting at the same instant (for example a new session's main turn and its session-title call)
 * may all attempt that refresh; after a rejected one every later turn fails with
 * `Failed to authenticate: OAuth session expired and could not be refreshed`.
 *
 * The gate is held from spawn until the process proves it is authenticated (see
 * `isAuthenticatedFrame`), exits, or the caller's safety timeout fires. Hosts configured with a
 * long-lived `oauthToken` never refresh, so callers skip the gate for them.
 *
 * `tryAcquire` is the synchronous fast path used when the host is idle, so an uncontended startup
 * spawns immediately; `acquire` queues FIFO behind the current holder.
 */
export class HostStartupGate {
  private readonly busy = new Set<string>();
  private readonly waiters = new Map<string, Array<() => void>>();

  /** Create the idempotent release callback for a host this caller now owns. */
  private hold(host: string): () => void {
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const queue = this.waiters.get(host);
      const next = queue?.shift();
      if (queue && queue.length === 0) {
        this.waiters.delete(host);
      }
      if (next) {
        // Ownership transfers directly to the next waiter; the host stays busy.
        next();
      } else {
        this.busy.delete(host);
      }
    };
  }

  /** Take the gate immediately, or `undefined` when another caller currently holds it. */
  tryAcquire(host: string): (() => void) | undefined {
    if (this.busy.has(host)) {
      return undefined;
    }
    this.busy.add(host);
    return this.hold(host);
  }

  /** Wait for every earlier startup on `host` to release, then hold the gate. */
  acquire(host: string): Promise<() => void> {
    const immediate = this.tryAcquire(host);
    if (immediate) {
      return Promise.resolve(immediate);
    }
    return new Promise<() => void>((resolve) => {
      let queue = this.waiters.get(host);
      if (!queue) {
        queue = [];
        this.waiters.set(host, queue);
      }
      queue.push(() => resolve(this.hold(host)));
    });
  }
}

/**
 * True when a CLI frame can only exist after the API answered (or the turn ended), so any OAuth
 * refresh is over. `system` frames do NOT qualify: the real CLI prints `init`, `status`, and
 * `api_retry` before authentication has completed.
 */
export function isAuthenticatedFrame(frame: { type: string }): boolean {
  return (
    frame.type === "stream_event" ||
    frame.type === "assistant" ||
    frame.type === "rate_limit_event" ||
    frame.type === "result"
  );
}
