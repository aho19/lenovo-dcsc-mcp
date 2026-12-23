import { z } from 'zod';

import type { DcscHttpClient, RequestCtx } from '../http/request.js';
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

export interface OfferedAdapter {
  code: string;
  description: string;
  section: string;
  /** Most units of the part this product takes, when DCSC states it. */
  max?: number;
}

/** Every part on a product's PCI tab, including those that need another base or riser than the one a launch preselects. */
export async function fetchOfferedAdapters(http: DcscHttpClient, ctx: RequestCtx, productCode: string): Promise<OfferedAdapter[]> {
  const raw = await queryDiscoveryHelper(http, ctx, { action: 'staticFeatures', params: { ctoCode: productCode, tab: 'PCI' } });
  const tab = parseResponse(StaticTabSchema, raw, { endpoint: 'ctos.staticFeatures', corrId: ctx.corrId });
  return (tab.subTabs ?? []).flatMap(subTab => subTab.sections ?? []).flatMap(section =>
    (section.features ?? []).map(({ code, description, max }) =>
      ({ code, description: description ?? '', section: section.name ?? '', ...(max != null ? { max } : {}) })));
}
