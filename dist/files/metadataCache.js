import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { logger } from '../http/trace.js';
import { sha256Hex } from '../session/valueDigest.js';
import { stateFile, writeFileAtomic } from '../session/persist.js';
import { errorMessage } from '../util/coerce.js';
/** Raise when the shape of a stored value changes; older files are then ignored. */
const FORMAT_VERSION = 1;
/** Keeps DCSC metadata across restarts. It only saves time, so a file that cannot be read or written is ignored. */
export class MetadataCache {
    #directory;
    constructor(config) {
        this.#directory = config.files.persistSessions ? join(dirname(stateFile(config)), 'metadata') : undefined;
    }
    read(key) {
        if (!this.#directory)
            return undefined;
        try {
            const stored = JSON.parse(readFileSync(this.#path(key), 'utf8'));
            const isUsable = stored.version === FORMAT_VERSION && stored.key === key && typeof stored.at === 'number';
            return isUsable ? { value: stored.value, at: stored.at } : undefined;
        }
        catch {
            return undefined;
        }
    }
    write(key, stored) {
        if (!this.#directory)
            return;
        try {
            mkdirSync(this.#directory, { recursive: true });
            writeFileAtomic(this.#path(key), JSON.stringify({ version: FORMAT_VERSION, key, ...stored }), { durable: false });
        }
        catch (error) {
            logger().warn({ err: errorMessage(error) }, 'Could not store DCSC metadata');
        }
    }
    #path(key) {
        return join(this.#directory, `${sha256Hex(key).slice(0, 32)}.json`);
    }
}
//# sourceMappingURL=metadataCache.js.map