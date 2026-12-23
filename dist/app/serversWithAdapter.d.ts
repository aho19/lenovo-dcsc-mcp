import type { Runtime } from './runtime.js';
/** Keeps one call near half a minute at the request pace, inside the per-call request budget and client timeouts. */
export declare const SERVERS_PER_CALL = 35;
/** Servers whose adapter list has a part matching every term of the query. */
export declare function serversWithAdapter(rt: Runtime, args: {
    query: string;
    categoryPath?: string[] | undefined;
    offset?: number | undefined;
    solutionMode?: string | undefined;
}): Promise<Record<string, unknown>>;
