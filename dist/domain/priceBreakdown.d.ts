import type { ConfigMode } from '../config/constants.js';
import type { RawConfiguration } from '../model/types.js';
interface PricedLine {
    code: string;
    description: string;
    quantity?: number;
    price: number | null;
}
export interface PriceBreakdown {
    hardware: number | null;
    software: PricedLine[];
    services: PricedLine[];
    unconfiguredParts?: PricedLine[];
    /** What DCSC charges beyond the lines above. */
    notItemised?: number;
    note: string;
}
/** Splits DCSC's total into the lines of its quote, which include licences and support that no selected part shows a price for. */
export declare function priceBreakdown(raw: RawConfiguration, mode?: ConfigMode): PriceBreakdown | undefined;
export {};
