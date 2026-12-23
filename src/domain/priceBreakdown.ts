import type { ConfigMode } from '../config/constants.js';
import type { RawConfiguration } from '../model/types.js';
import { buildExportGroups, type ExportGroupProduct } from './exportGroups.js';
import { availablePrice, configurationListPrice } from './pricing.js';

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

/** Lenovo cuts the hardware price of a quote to whole cents. */
const ROUNDING = 0.02;

const NOTE = 'The lines of the Lenovo quote for one unit, which add up to totalPrice, with notItemised if present. hardware is the selected parts plus what ' +
  'cannot be selected: system board, brackets, fillers and factory work.';

/** Splits DCSC's total into the lines of its quote, which include licences and support that no selected part shows a price for. */
export function priceBreakdown(raw: RawConfiguration, mode?: ConfigMode): PriceBreakdown | undefined {
  const total = configurationListPrice(raw);
  if (total === null) return undefined;
  const products = buildExportGroups({ ...raw, quantity: 1 }, undefined, mode).flatMap((group) => group.products);
  const lines = (...types: Array<ExportGroupProduct['type']>): PricedLine[] => products
    .filter(({ type, unitPrice }) => types.includes(type) && unitPrice !== 0)
    .map(({ code, description, quantity, unitPrice }) => ({ code, description, ...(quantity > 1 ? { quantity } : {}),
      price: availablePrice(unitPrice === null ? null : unitPrice * quantity) }));
  const hardware = lines('hardware');
  const software = lines('hipo');
  const services = lines('servicectohipo', 'service', 'added-options');
  const unconfiguredParts = lines('unconfigured');
  const notItemised = [...hardware, ...software, ...services, ...unconfiguredParts]
    .reduce((rest, { price }) => price === null || rest === null ? null : rest - price, total as number | null);
  return {
    hardware: hardware[0]?.price ?? null,
    software,
    services,
    ...(unconfiguredParts.length > 0 ? { unconfiguredParts } : {}),
    ...(notItemised !== null && Math.abs(notItemised) > ROUNDING ? { notItemised: Math.round(notItemised * 100) / 100 } : {}),
    note: NOTE,
  };
}
