import { db } from '../lib/db.js';
import { env } from '../env.js';

/**
 * Runtime settings the operator can change without a redeploy.
 *
 * The house edge used to be TRADE_HOUSE_EDGE, which meant repricing the product
 * required a deploy — and in practice meant it never got repriced. It now lives
 * beside the operator float: stored, audited, changeable from the console.
 *
 * ## Why it is cached rather than read per trade
 *
 * Pricing a position must not depend on a database round trip. A slow read
 * would delay the entry stamp, which is the one moment where latency turns into
 * uncontrolled slippage for the trader. So the value is held in memory, refreshed
 * on a timer and immediately on an admin change, and every read is synchronous.
 *
 * A failed refresh keeps the last known value rather than falling back to the
 * deploy-time default. Silently reverting to a different price because a
 * database blinked would be worse than being briefly stale: traders would be
 * charged one spread while the console showed another.
 */

const REFRESH_MS = 30_000;

class Settings {
  private edge: number = env.houseEdge;
  private edgeIsManaged = false;
  private rigOn = false;
  private timer: NodeJS.Timeout | null = null;

  /** The live house edge. Synchronous on purpose — see the note above. */
  houseEdge(): number {
    return this.edge;
  }

  /** True once it has been set from the console rather than inherited from the deploy. */
  isManaged(): boolean {
    return this.edgeIsManaged;
  }

  /**
   * Whether the console has armed the test rig.
   *
   * Cached like the edge and for the same reason: it is read in the settlement
   * path, which must not wait on a database. Up to thirty seconds stale, which
   * is the behaviour to want — switching it off and having trades already in
   * flight finish under the old setting is more predictable than a change that
   * lands halfway through a position.
   */
  testRigOn(): boolean {
    return this.rigOn;
  }

  async refresh(): Promise<number> {
    try {
      const { data, error } = await db
        .from('platform_settings')
        .select('key, value')
        .in('key', ['house_edge', 'test_rig']);
      if (error) throw new Error(error.message);
      const rows = (data ?? []) as Array<{ key: string; value: string | number }>;

      // Absent means off. A row that has never been written is the ordinary
      // state of a platform that has never armed the rig, and it must not be
      // mistaken for a failed read — which is why this is only reached once
      // the query itself has succeeded.
      const rig = rows.find((r) => r.key === 'test_rig');
      this.rigOn = rig ? Number(rig.value) === 1 : false;

      const row = rows.find((r) => r.key === 'house_edge') ?? null;
      if (row) {
        const value = Number(row.value);
        // Same bound the database enforces. A value outside it means something
        // wrote to the table directly, and the safe response is to ignore it
        // rather than price trades from it.
        if (Number.isFinite(value) && value >= 0 && value <= 0.2) {
          this.edge = value;
          this.edgeIsManaged = true;
        } else {
          console.error('[settings] house_edge out of range (' + value + '), keeping ' + this.edge);
        }
      }
    } catch (err) {
      console.error('[settings] could not refresh:', err);
    }
    return this.edge;
  }

  start(): void {
    if (this.timer) return;
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), REFRESH_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

export const settings = new Settings();
