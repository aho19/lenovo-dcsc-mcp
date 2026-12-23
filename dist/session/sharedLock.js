import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
const WAIT_MS = 10_000;
/**
 * Runs a step while no other client on the machine runs one on the same folder. SQLite is used only
 * for its file lock, which the operating system releases when a client crashes.
 */
export function withSharedLock(directory, run) {
    const lock = new DatabaseSync(join(directory, 'lock.db'));
    try {
        lock.exec(`PRAGMA busy_timeout = ${WAIT_MS}; BEGIN EXCLUSIVE`);
        return run();
    }
    finally {
        lock.close();
    }
}
//# sourceMappingURL=sharedLock.js.map