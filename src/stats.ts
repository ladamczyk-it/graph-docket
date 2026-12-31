import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeAtomic } from './registry.js';

const KEEP_DAYS = 90;
// Both names come from the caller, so their length and number are capped.
const MAX_KEYS_PER_DAY = 100;
const clean = (value: string) => value.replace(/[^\w./-]/g, '').slice(0, 40) || 'unknown';

/** MCP calls per day, keyed "<tool> <client>", kept in the data volume so upgrades do not reset them. */
export class Stats {
  private writing = Promise.resolve();

  private constructor(private readonly file: string, readonly days: Record<string, Record<string, number>>) {}

  static async open(dataDir: string): Promise<Stats> {
    const file = join(dataDir, 'stats.json');
    const raw = await readFile(file, 'utf8').catch((error) => {
      if (error.code === 'ENOENT') return '{}';
      throw error;
    });
    return new Stats(file, JSON.parse(raw));
  }

  /** `initialize` marks a connection; every other name is a tool call. */
  record(name: string, userAgent = ''): Promise<void> {
    const key = `${clean(name)} ${clean(userAgent.split(' ')[0])}`;
    console.log(`mcp ${key}`);
    const day = (this.days[new Date().toISOString().slice(0, 10)] ??= {});
    if (!(key in day) && Object.keys(day).length >= MAX_KEYS_PER_DAY) return this.writing;
    day[key] = (day[key] ?? 0) + 1;
    for (const old of Object.keys(this.days).sort().slice(0, -KEEP_DAYS)) delete this.days[old];
    // One write at a time: they share a temp file. A failed write must not fail the call.
    this.writing = this.writing
      .then(() => writeAtomic(this.file, JSON.stringify(this.days, null, 2)))
      .catch((error) => console.error(`stats: ${error.message}`));
    return this.writing;
  }
}
