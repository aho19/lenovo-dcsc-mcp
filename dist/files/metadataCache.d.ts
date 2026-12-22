import type { Config } from '../config/schema.js';
export interface StoredValue<T> {
    value: T;
    at: number;
}
/** Keeps DCSC metadata across restarts. It only saves time, so a file that cannot be read or written is ignored. */
export declare class MetadataCache {
    #private;
    constructor(config: Config);
    read<T>(key: string): StoredValue<T> | undefined;
    write<T>(key: string, stored: StoredValue<T>): void;
}
