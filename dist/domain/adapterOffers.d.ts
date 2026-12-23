import type { DcscHttpClient, RequestCtx } from '../http/request.js';
export interface OfferedAdapter {
    code: string;
    description: string;
    section: string;
    /** Most units of the part this product takes, when DCSC states it. */
    max?: number;
}
/** Every part on a product's PCI tab, including those that need another base or riser than the one a launch preselects. */
export declare function fetchOfferedAdapters(http: DcscHttpClient, ctx: RequestCtx, productCode: string): Promise<OfferedAdapter[]>;
