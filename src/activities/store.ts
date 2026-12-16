import type { Database } from "../database";

export type Rotation = { history: string[]; due: number };
export type Mode = "pause" | "rotate" | "clear";

// One poll for all live profiles. Preview never opens this store.
export class ActivityStore {
  constructor(private db: Database) {}

  async mode(): Promise<Mode> {
    const { rows } = await this.db.query("SELECT mode FROM activity_control WHERE singleton");
    const mode = rows[0]?.mode;
    if (mode !== "rotate" && mode !== "clear" && mode !== "pause") throw Error();
    return mode;
  }

  async read(bot: string): Promise<Rotation | undefined> {
    const { rows } = await this.db.query("SELECT history,due_ms FROM activity_rotation WHERE bot_id=$1", [bot]);
    if (!rows.length) return;
    const { history, due_ms } = rows[0];
    if (!Array.isArray(history) || history.length > 5 || !Number.isSafeInteger(Number(due_ms))) throw Error();
    return { history, due: Number(due_ms) };
  }

  // Reserve before publishing. Concurrent workers cannot both claim a due rotation.
  async reserve(bot: string, rotation: Rotation, now: number) {
    const { rows } = await this.db.query(
      `INSERT INTO activity_rotation AS r(bot_id,history,due_ms)
       SELECT $1,$2::text[],$3 FROM activity_control WHERE singleton AND mode='rotate'
       ON CONFLICT (bot_id) DO UPDATE SET history=excluded.history,due_ms=excluded.due_ms
       WHERE r.due_ms <= $4 RETURNING bot_id`,
      [bot, rotation.history, rotation.due, now]);
    return rows.length === 1;
  }
}
