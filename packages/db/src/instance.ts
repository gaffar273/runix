import { setTimeout as delay } from "node:timers/promises";
import { setInstanceId } from "@runix/shared/container";
import { db } from "./client.js";

/**
 * Reads this install's permanent ID from settings, creating it the first time, and hands it to
 * @runix/shared/container, which labels every container and image with it. Every process that
 * starts containers (API, worker, proxy) calls this at startup.
 */
export async function loadInstanceId(): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    try {
      await db.query(`INSERT INTO settings (key, value) VALUES ('instance', to_jsonb(gen_random_uuid()::text))
        ON CONFLICT (key) DO NOTHING`);
      const { rows: [row] } = await db.query("SELECT value FROM settings WHERE key = 'instance'");
      if (typeof row?.value !== "string") throw new Error("settings.instance is missing or not a string");
      setInstanceId(row.value);
      return row.value;
    } catch (error) {
      // The proxy can start before the API or worker has created the settings table.
      if ((error as { code?: string }).code !== "42P01" || attempt >= 60) throw error;
      await delay(2000);
    }
  }
}
