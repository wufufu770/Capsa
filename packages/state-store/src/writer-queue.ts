/**
 * Single-writer serial queue (spec §3.2: exactly one process owns the state DB).
 *
 * All mutations funnel through `run`, which awaits the previous operation, so
 * interleaving JS callbacks can never produce two concurrent write
 * transactions on the same connection.
 */
export class WriterQueue {
  private tail: Promise<unknown> = Promise.resolve();
  private depth = 0;

  run<T>(fn: () => Promise<T> | T): Promise<T> {
    this.depth++;
    const next = this.tail.then(fn, fn).finally(() => {
      this.depth--;
    });
    // Keep the chain alive even if `fn` rejects.
    this.tail = next.catch(() => undefined);
    return next;
  }

  get pending(): number {
    return this.depth;
  }

  async drain(): Promise<void> {
    await this.tail;
  }
}
