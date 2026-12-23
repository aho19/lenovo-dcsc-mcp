import type { DcscHttpClient, RequestCtx } from '../http/request.js';
export interface FetchSupplyStatusInput {
    code: string;
    type?: 'Option' | 'CTO' | 'LFO' | string | undefined;
    country?: string | undefined;
}
export interface SupplyStatusResult {
    code: string;
    type: string;
    country: string;
    shippingStatus: string[];
    raw: unknown;
}
export type SupplyLevel = 'available' | 'limited' | 'at-risk' | 'constrained' | 'end-of-life' | 'unknown';
/** Decodes shippingStatus as the website does, e.g. `available` or `at-risk (available week 1-2, at-risk week 3-13)`. */
export declare function describeSupply(shippingStatus: readonly string[] | undefined): string;
/**
 * Fetches supply status and shipping lead-times.
 * Endpoint: GET /supply/status?country=...&type=...&code=...
 */
export declare function fetchSupplyStatus(http: DcscHttpClient, ctx: RequestCtx, input: FetchSupplyStatusInput): Promise<SupplyStatusResult>;
