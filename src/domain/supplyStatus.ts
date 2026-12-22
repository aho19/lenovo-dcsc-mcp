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

export interface SupplySummary {
  level: SupplyLevel;
  description: string;
  /** Per-period levels, present only when they differ from each other. */
  periods?: Record<string, SupplyLevel>;
}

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

/** Meaning of each position in a shippingStatus array; the website shows the last one as the overall status. */
const SUPPLY_PERIODS = ['week 1', 'week 2', 'weeks 3-4', 'weeks 5-8', 'weeks 9-13', 'next 4 weeks'] as const;

/** Decodes shippingStatus as the website does; undefined when DCSC supplies no complete status. */
export function summarizeSupply(shippingStatus: readonly string[] | undefined): SupplySummary | undefined {
  if (shippingStatus?.length !== SUPPLY_PERIODS.length) return undefined;
  const statuses = shippingStatus.map((code) =>
    SUPPLY_STATUS[code] ?? { level: 'unknown' as const, description: `Unrecognised DCSC supply status ${code}` });
  const overall = statuses.at(-1)!;
  const varies = statuses.some((status) => status.level !== overall.level);
  return {
    ...overall,
    ...(varies ? { periods: Object.fromEntries(SUPPLY_PERIODS.map((period, i) => [period, statuses[i]!.level])) } : {}),
  };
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
