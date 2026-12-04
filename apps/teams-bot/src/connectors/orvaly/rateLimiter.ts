/** Allows at most `max` calls per `windowMs`, and at least `minGapMs` apart. */
export class RateLimiter {
  private stamps: number[] = [];
  constructor(
    private max = 6,
    private windowMs = 60_000,
    private minGapMs = 3_000,
    private now: () => number = Date.now,
  ) {}
  /** ms to wait before the next allowed call (0 = go now). */
  waitMs(): number {
    const t = this.now();
    this.stamps = this.stamps.filter((s) => t - s < this.windowMs);
    const last = this.stamps[this.stamps.length - 1];
    const gap = last === undefined ? 0 : Math.max(0, this.minGapMs - (t - last));
    const win = this.stamps.length >= this.max ? this.windowMs - (t - this.stamps[0]) : 0;
    return Math.max(gap, win);
  }
  record() { this.stamps.push(this.now()); }
}
