/**
 * jfederico/bigbluebutton#20 — a user calls the moderator from a breakout room at most once per
 * cooldown (html5 waits 30 s), since each call posts in the meeting's public chat.
 *
 * Kept per userId across connections (a user may have several), by the gateway for all of them.
 * A refused call does not restart the cooldown. One timestamp per user who called; entries older
 * than the cooldown are dropped as new calls come in.
 */
export class CallModeratorCooldown {
  private readonly lastCall = new Map<string, number>();

  constructor(private readonly cooldownMs: number) {}

  /** True, and records nowMs, when the user may call now. A cooldown of 0 always admits. */
  allow(userId: string, nowMs: number): boolean {
    if (this.cooldownMs <= 0) return true;
    const last = this.lastCall.get(userId);
    if (last !== undefined && nowMs - last < this.cooldownMs) return false;
    this.lastCall.set(userId, nowMs);
    if (this.lastCall.size > 10_000) this.prune(nowMs);
    return true;
  }

  private prune(nowMs: number): void {
    for (const [user, at] of this.lastCall) if (nowMs - at >= this.cooldownMs) this.lastCall.delete(user);
  }
}
