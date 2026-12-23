/**
 * Runs a step while no other client on the machine runs one on the same folder. SQLite is used only
 * for its file lock, which the operating system releases when a client crashes.
 */
export declare function withSharedLock<T>(directory: string, run: () => T): T;
