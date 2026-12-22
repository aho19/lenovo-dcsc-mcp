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

const CONSTRAINED = 'Constrained. Availability subject to lead times greater than 8 weeks';

/** The website's supply status legend; DCSC itself returns only the codes. */
const SUPPLY_STATUS: Record<string, { level: SupplyLevel; description: string }> = {
  2: { level: 'available', description: 'Readily available supply' },
  10: { level: 'available', description: 'Supply available' },
  11: { level: 'available', description: 'Extremely long lead time material' },
  12: { level: 'available', description: 'Buy to order material, only purchased when requested' },
  13: { level: 'available', description: 'In end of life process, to be withdrawn in more than 30 days' },
  14: { level: 'available', description: 'New product, ship support on' },
  20: { level: 'limited', description: 'Limited supply availability' },
  21: { level: 'limited', description: 'Extremely long lead time material' },
  22: { level: 'limited', description: 'Buy to order material, only purchased when requested' },
  23: { level: 'limited', description: 'End of life within 7 to 30 days' },
  24: { level: 'limited', description: 'New product, ship support on' },
  30: { level: 'at-risk', description: 'Supply availability risk' },
  31: { level: 'at-risk', description: 'Extremely long lead time material' },
  32: { level: 'at-risk', description: 'Buy to order material, only purchased when requested' },
  33: { level: 'end-of-life', description: 'End of life within 7 days' },
  34: { level: 'at-risk', description: 'Promotion material' },
  35: { level: 'at-risk', description: 'New product without ship support' },
  36: { level: 'at-risk', description: 'New product, ship support on' },
  37: { level: 'at-risk', description: 'Supply data is not available' },
  38: { level: 'at-risk', description: 'The BOM is not available' },
  39: { level: 'at-risk', description: 'The material part number is inactive' },
  43: { level: 'at-risk', description: 'End of life within 30 days' },
  ...Object.fromEntries(Array.from({ length: 11 }, (_, i) => [50 + i, { level: 'constrained', description: CONSTRAINED }])),
};

/** Weeks covered by each position in a shippingStatus array; a sixth entry is the overall status the website shows. */
const SUPPLY_WEEKS = [[1, 1], [2, 2], [3, 4], [5, 8], [9, 13]] as const;
/** Codes whose level already says everything their description does. */
const PLAIN_STATUS_CODES = new Set(['2', '10', '20', '30', ...Array.from({ length: 11 }, (_, i) => String(50 + i))]);

/** Decodes shippingStatus as the website does, e.g. `available` or `at-risk (available week 1-2, at-risk week 3-13)`. */
export function describeSupply(shippingStatus: readonly string[] | undefined): string {
  if (shippingStatus?.length !== SUPPLY_WEEKS.length + 1) return 'unknown';
  const levels = shippingStatus.map((code): SupplyLevel => SUPPLY_STATUS[code]?.level ?? 'unknown');
  const overall = levels.at(-1)!;
  if (levels.every((level) => level === overall)) {
    const code = shippingStatus.at(-1)!;
    const description = PLAIN_STATUS_CODES.has(code) ? undefined : SUPPLY_STATUS[code]?.description ?? `DCSC status ${code}`;
    return description ? `${overall} (${description})` : overall;
  }
  const spans: Array<{ level: SupplyLevel; from: number; to: number }> = [];
  for (const [i, [from, to]] of SUPPLY_WEEKS.entries()) {
    const previous = spans.at(-1);
    if (previous && previous.level === levels[i]) previous.to = to;
    else spans.push({ level: levels[i]!, from, to });
  }
  const weeks = spans.map(({ level, from, to }) => `${level} week ${from === to ? from : `${from}-${to}`}`);
  return `${overall} (${weeks.join(', ')})`;
}

export interface FetchEsdInfoInput {
  action: 'info' | 'alternative';
  payload: Record<string, unknown>;
}

export interface EsdInfoResult {
  action: 'info' | 'alternative';
  data: unknown;
  raw: unknown;
}

/**
 * Fetches supply status and shipping lead-times.
 * Endpoint: GET /supply/status?country=...&type=...&code=...
 */
export async function fetchSupplyStatus(
  http: DcscHttpClient,
  ctx: RequestCtx,
  input: FetchSupplyStatusInput,
): Promise<SupplyStatusResult> {
  const country = input.country ?? ctx.locale.country;
  const type = input.type ?? 'Option';
  const code = input.code;

  const res = await http.send({
    endpoint: 'supply_status',
    method: 'GET',
    path: '/supply/status',
    query: {
      country,
      type,
      code,
    },
    responseKind: 'json',
    timeoutClass: 'interactive',
    requiresSolution: false,
    ctx,
  });

  const raw = res.raw;
  let shippingStatus: string[] = [];

  const items = Array.isArray(raw) ? raw : [raw];
  for (const item of items) {
    if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>;
      if (Array.isArray(rec.shippingStatus)) {
        shippingStatus = rec.shippingStatus.map((v) => String(v));
        break;
      }
    }
  }

  return {
    code,
    type,
    country,
    shippingStatus,
    raw,
  };
}

/**
 * Fetches ESD (Electronic Software Delivery) info or alternatives.
 * Endpoints:
 * - POST /sst/esd/info
 * - POST /sst/esd/alternative
 */
export async function fetchEsdInfo(
  http: DcscHttpClient,
  ctx: RequestCtx,
  input: FetchEsdInfoInput,
): Promise<EsdInfoResult> {
  const path = input.action === 'info' ? '/sst/esd/info' : '/sst/esd/alternative';
  const endpoint = input.action === 'info' ? 'sst_esd_info' : 'sst_esd_alternative';

  const res = await http.send({
    endpoint,
    method: 'POST',
    path,
    body: { kind: 'json', value: input.payload },
    responseKind: 'json',
    timeoutClass: 'interactive',
    requiresSolution: false,
    ctx,
  });

  return {
    action: input.action,
    data: res.raw,
    raw: res.raw,
  };
}
