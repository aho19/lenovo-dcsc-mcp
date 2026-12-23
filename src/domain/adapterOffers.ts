import { z } from 'zod';

import type { DcscHttpClient, RequestCtx } from '../http/request.js';
import { parseResponse } from '../schemas/parse.js';

const StaticTabSchema = z.object({
  subTabs: z.array(z.object({
    sections: z.array(z.object({
      name: z.string().nullish(),
      features: z.array(z.object({ code: z.string(), description: z.string().nullish() })).nullish(),
    })).nullish(),
  })).nullish(),
});

export interface OfferedAdapter {
  code: string;
  description: string;
  section: string;
}

/** Every part on a product's PCI tab, including those that need another base or riser than the one a launch preselects. */
export async function fetchOfferedAdapters(http: DcscHttpClient, ctx: RequestCtx, productCode: string): Promise<OfferedAdapter[]> {
  const endpoint = 'ctos.staticFeatures';
  const res = await http.send({
    endpoint, method: 'POST', path: `/ctos/${encodeURIComponent(productCode)}/PCI/staticFeatures`,
    body: { kind: 'json', value: {} }, responseKind: 'json', timeoutClass: 'interactive', requiresSolution: true, ctx,
  });
  const tab = parseResponse(StaticTabSchema, res.raw, { endpoint, corrId: ctx.corrId, requestId: res.requestId });
  return (tab.subTabs ?? []).flatMap(subTab => subTab.sections ?? []).flatMap(section =>
    (section.features ?? []).map(({ code, description }) => ({ code, description: description ?? '', section: section.name ?? '' })));
}
