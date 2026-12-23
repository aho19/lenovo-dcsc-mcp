export type BreakerState = 'closed' | 'open' | 'half-open';
export interface BreakerOptions {
    windowSize: number;
    windowMs: number;
    minSamples: number;
    failureRatio: number;
    consecutive5xxTrip: number;
    openMs: number;
    halfOpenSuccesses: number;
}
/**
 * One circuit breaker per host. Half-open lets one waiting request at a time through as the probe.
 */
export declare class CircuitBreaker {
    #private;
    private readonly opts;
    constructor(opts: BreakerOptions);
    get state(): BreakerState;
    /** Whether a request may proceed right now. */
    canPass(): boolean;
    /** Whether DCSC still failed after a pause, so that waiting for the next one is no use. */
    get stillFailing(): boolean;
    msUntilClose(now?: number): number;
    recordSuccess(now?: number): void;
    recordFailure(opts: {
        serverError: boolean;
        now?: number;
    }): void;
    /** Forces the breaker open, e.g. for the WAF cooldown. Longest wins. */
    forceOpen(durationMs: number, reason: string, now?: number): void;
}
