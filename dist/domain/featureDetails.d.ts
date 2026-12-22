import type { DcscHttpClient, RequestCtx } from '../http/request.js';
export interface UpstreamFeatureDetail {
    code: string;
    category?: string | undefined;
    description: string;
    unitPrice?: number | undefined;
    priceNotAvailable?: boolean | undefined;
    priceNotCredible?: boolean | undefined;
    noCharge?: boolean | undefined;
    specialBid?: boolean | undefined;
    type?: string | undefined;
    announceDate?: string | undefined;
    withdrawnDate?: string | undefined;
    shippingStatus?: string[] | undefined;
    optionCode?: string | undefined;
    productNumber?: string | undefined;
    recommendedFeature?: boolean | undefined;
    topChoice?: boolean | undefined;
    isPinned?: boolean | undefined;
    eccnRestricted?: boolean | undefined;
    attributeMap?: Record<string, string> | undefined;
    attributeShowInPageMap?: Record<string, boolean> | undefined;
    attachedFeatures?: unknown[] | undefined;
    topologies?: unknown[] | undefined;
    marketingTag?: string[] | undefined;
    [key: string]: unknown;
}
export interface FeatureDetailsResultItem {
    id?: string | undefined;
    ctoCode: string;
    features: UpstreamFeatureDetail[];
}
/**
 * Queries Lenovo DCSC upstream POST /ctos/featureDetails for full spec details,
 * lifecycle dates, shipping lead times, commercial flags, and pricing.
 */
export declare function fetchUpstreamFeatureDetails(http: DcscHttpClient, ctx: RequestCtx, ctoCode: string, sessionId: string, featureCodes: string[]): Promise<UpstreamFeatureDetail[]>;
/** What DCSC adds to a part beyond its option row; flags appear only when set. */
export interface FeatureSpecSummary {
    code: string;
    description: string;
    supply: string;
    announced?: string;
    /** Withdrawal date, when one is set. */
    withdraws?: string;
    topChoice?: true;
    recommended?: true;
    marketingTags?: string[];
    specialBid?: true;
}
export declare function summarizeFeatureSpec(detail: UpstreamFeatureDetail): FeatureSpecSummary;
