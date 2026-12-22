import { describeSupply } from './supplyStatus.js';
/**
 * Queries Lenovo DCSC upstream POST /ctos/featureDetails for full spec details,
 * lifecycle dates, shipping lead times, commercial flags, and pricing.
 */
export async function fetchUpstreamFeatureDetails(http, ctx, ctoCode, sessionId, featureCodes) {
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
    const list = res.raw;
    if (!Array.isArray(list) || list.length === 0) {
        return [];
    }
    return list[0]?.features ?? [];
}
const NO_WITHDRAWAL_YEAR = '2999';
export function summarizeFeatureSpec(detail) {
    const hasWithdrawalDate = detail.withdrawnDate && !detail.withdrawnDate.startsWith(NO_WITHDRAWAL_YEAR);
    return {
        code: detail.code,
        description: detail.description,
        supply: describeSupply(detail.shippingStatus),
        ...(detail.announceDate ? { announced: detail.announceDate } : {}),
        ...(hasWithdrawalDate ? { withdraws: detail.withdrawnDate } : {}),
        ...(detail.topChoice ? { topChoice: true } : {}),
        ...(detail.recommendedFeature ? { recommended: true } : {}),
        ...(detail.marketingTag?.length ? { marketingTags: detail.marketingTag } : {}),
        ...(detail.specialBid ? { specialBid: true } : {}),
    };
}
//# sourceMappingURL=featureDetails.js.map