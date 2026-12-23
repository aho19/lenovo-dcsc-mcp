import { z } from 'zod';
import { parseResponse } from '../schemas/parse.js';
import { queryDiscoveryHelper } from './discoveryHelpers.js';
const StaticTabSchema = z.object({
    subTabs: z.array(z.object({
        sections: z.array(z.object({
            name: z.string().nullish(),
            features: z.array(z.object({ code: z.string(), description: z.string().nullish(), max: z.number().nullish() })).nullish(),
        })).nullish(),
    })).nullish(),
});
/** Every part on a product's PCI tab, including those that need another base or riser than the one a launch preselects. */
export async function fetchOfferedAdapters(http, ctx, productCode) {
    const raw = await queryDiscoveryHelper(http, ctx, { action: 'staticFeatures', params: { ctoCode: productCode, tab: 'PCI' } });
    const tab = parseResponse(StaticTabSchema, raw, { endpoint: 'ctos.staticFeatures', corrId: ctx.corrId });
    return (tab.subTabs ?? []).flatMap(subTab => subTab.sections ?? []).flatMap(section => (section.features ?? []).map(({ code, description, max }) => ({ code, description: description ?? '', section: section.name ?? '', ...(max != null ? { max } : {}) })));
}
//# sourceMappingURL=adapterOffers.js.map