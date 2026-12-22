import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { Config } from '../config/schema.js';
import { logger } from '../http/trace.js';
import { sha256Hex } from '../session/valueDigest.js';
import { stateFile, writeFileAtomic } from '../session/persist.js';
import { errorMessage } from '../util/coerce.js';

/** Raise when the shape of a stored value changes; older files are then ignored. */
const FORMAT_VERSION = 1;

export interface StoredValue<T> {
  value: T;
  at: number;
}

/** Keeps DCSC metadata across restarts. It only saves time, so a file that cannot be read or written is ignored. */
export class MetadataCache {
  readonly #directory: string | undefined;

  constructor(config: Config) {
    this.#directory = config.files.persistSessions ? join(dirname(stateFile(config)), 'metadata') : undefined;
  }

  read<T>(key: string): StoredValue<T> | undefined {
    if (!this.#directory) return undefined;
    try {
      const stored = JSON.parse(readFileSync(this.#path(key), 'utf8')) as StoredValue<T> & { version?: unknown; key?: unknown };
      const isUsable = stored.version === FORMAT_VERSION && stored.key === key && typeof stored.at === 'number';
      return isUsable ? { value: stored.value, at: stored.at } : undefined;
    } catch {
      return undefined;
    }
  }

  write<T>(key: string, stored: StoredValue<T>): void {
    if (!this.#directory) return;
    try {
      mkdirSync(this.#directory, { recursive: true });
      writeFileAtomic(this.#path(key), JSON.stringify({ version: FORMAT_VERSION, key, ...stored }), { durable: false });
    } catch (error) {
      logger().warn({ err: errorMessage(error) }, 'Could not store DCSC metadata');
    }
  }

  #path(key: string): string {
    return join(this.#directory!, `${sha256Hex(key).slice(0, 32)}.json`);
  }
}
