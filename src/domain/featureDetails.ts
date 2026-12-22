import type { DcscHttpClient, RequestCtx } from '../http/request.js';
import { describeSupply } from './supplyStatus.js';

export interface FeaturePriceDetail {
  priceTypeId: number;
  price: number;
  priceNotAvailable?: boolean | undefined;
}

export interface UpstreamFeatureDetail {
  code: string;
  displayCode?: string | undefined;
  category?: string | undefined;
  description: string;
  unitPrice?: number | undefined;
  prices?: FeaturePriceDetail[] | undefined;
  priceNotAvailable?: boolean | undefined;
  priceNotCredible?: boolean | undefined;
  noCharge?: boolean | undefined;
  specialBid?: boolean | undefined;
  type?: string | undefined;
  announceDate?: string | undefined;
  withdrawnDate?: string | undefined;
  shippingStatus?: string[] | undefined;
  shipDate?: string | undefined;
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
export async function fetchUpstreamFeatureDetails(
  http: DcscHttpClient,
  ctx: RequestCtx,
  ctoCode: string,
  sessionId: string,
  featureCodes: string[],
): Promise<UpstreamFeatureDetail[]> {
  if (!featureCodes || featureCodes.length === 0) {
    return [];
  }

  const payload = [
    {
      id: sessionId,
      ctoCode,
      resultFeatures: featureCodes.map((code) => ({
        code,
        ctoCode,
      })),
    },
  ];

  const res = await http.send({
    endpoint: 'feature_details',
    method: 'POST',
    path: '/ctos/featureDetails',
    body: { kind: 'json', value: payload },
    responseKind: 'json',
    timeoutClass: 'fast',
    ctx,
  });

  const list = res.raw as FeatureDetailsResultItem[] | undefined;
  if (!Array.isArray(list) || list.length === 0) {
    return [];
  }

  return list[0]?.features ?? [];
}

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

const NO_WITHDRAWAL_YEAR = '2999';

export function summarizeFeatureSpec(detail: UpstreamFeatureDetail): FeatureSpecSummary {
  const hasWithdrawalDate = detail.withdrawnDate && !detail.withdrawnDate.startsWith(NO_WITHDRAWAL_YEAR);
  return {
    code: detail.code,
    description: detail.description,
    supply: describeSupply(detail.shippingStatus),
    ...(detail.announceDate ? { announced: detail.announceDate } : {}),
    ...(hasWithdrawalDate ? { withdraws: detail.withdrawnDate! } : {}),
    ...(detail.topChoice ? { topChoice: true } : {}),
    ...(detail.recommendedFeature ? { recommended: true } : {}),
    ...(detail.marketingTag?.length ? { marketingTags: detail.marketingTag } : {}),
    ...(detail.specialBid ? { specialBid: true } : {}),
  };
}
