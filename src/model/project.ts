import type { ConfigIndex, ListedFeature, SectionRef } from './index.js';
import type { IndexedFeature, RawConfiguration, RawResourceTracker } from './types.js';
import type { FeatureSpecSummary } from '../domain/featureDetails.js';
import { availablePrice, configurationListPrice } from '../domain/pricing.js';
import { inspectPowerControls } from '../domain/powerControls.js';
import { isObject, type Obj, objectItems } from '../util/coerce.js';
import { jsonBytes } from '../util/jsonBytes.js';
import { PAGE_BYTE_BUDGET } from '../config/constants.js';

/**
 * Progressive disclosure.
 *
 * The raw launch payload is ~150 KB and cannot enter an LLM's context. These
 * projections are strict subsets, each one a drill-down from the last:
 *
 *   L0  session summary   — tabs, counts, subtotals, constraints   (~800 B)
 *   L1  tab view          — sections + current selections, no features
 *   L2  section view      — one line per feature, paginated
 *   L3  feature detail    — everything, for a handful of codes
 *
 * Every projection is byte-budgeted. Silently exceeding the budget would blow
 * the context window the whole design exists to protect.
 */


/** Descriptions carry markup and boilerplate; list views get a short form. */
export function shortDesc(text: string, max = 90): string {
  const clean = text.replace(/<br\s*\/?>/gi, ' ').replace(/<\/?[a-z][^>]*>/gi, '').replace(/\s+/g, ' ').trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

export const readableRuleText = (text: string): string => shortDesc(cleanRuleText(text), Infinity);

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

export interface Constraint {
  name: string;
  used: number;
  capacity: number;
  unit?: string | undefined;
  breached: boolean;
}

/**
 * `resourceTrackers` is the prevention layer: showing "PCIe slots 4/4" stops
 * the model attempting a fifth adapter, which is cheaper than surfacing the
 * resulting error afterwards.
 */
export function projectConstraints(raw: RawConfiguration): Constraint[] {
  const trackers = (raw.resourceTrackers ?? []) as RawResourceTracker[];
  const out: Constraint[] = [];

  for (const tracker of trackers) {
    const total = findResource(tracker, /^total\b/i);
    const available = findResource(tracker, /^available\b/i);

    // Trackers that report only a quantity (e.g. "Total Ordered: 64.0GB")
    // carry no capacity, so there is no constraint to express.
    if (total === undefined || available === undefined) continue;

    const constraint: Constraint = {
      name: tracker.description ?? tracker.key ?? 'resource',
      used: total - available,
      capacity: total,
      breached: available < 0,
    };
    if (tracker.unit != null) constraint.unit = tracker.unit;
    out.push(constraint);
  }
  return out;
}

/**
 * Pulls a numeric resource by label. Values arrive as strings and some carry
 * units ("64.0GB"), which is why only the plain-numeric ones are usable as
 * capacity figures.
 */
function findResource(
  tracker: RawResourceTracker,
  labelPattern: RegExp,
): number | undefined {
  for (const entry of tracker.resources ?? []) {
    const label = entry.label ?? '';
    if (!labelPattern.test(label)) continue;
    const value = (entry.value ?? '').trim();
    if (!/^-?\d+(\.\d+)?$/.test(value)) continue;
    return Number(value);
  }
  return undefined;
}

/** Constraints on one line each, e.g. `Memory: "16/32 Slots"`. */
export function formatConstraints(constraints: Constraint[]): Record<string, string> {
  return Object.fromEntries(constraints.map(({ name, used, capacity, unit, breached }) =>
    [name, `${used}/${capacity}${unit ? ` ${unit}` : ''}${breached ? ' BREACHED' : ''}`]));
}

export interface ResourceTrackerView {
  name: string;
  unit?: string | undefined;
  resources: Array<{ label: string; value: string }>;
}

/** The configurator's Resource Tracker panel: slot and bay occupancy exactly as DCSC reports it. */
export function projectResourceTrackers(raw: RawConfiguration): ResourceTrackerView[] {
  return (raw.resourceTrackers ?? []).map((tracker) => ({
    name: tracker.description ?? tracker.key ?? 'resource',
    ...(tracker.unit != null ? { unit: tracker.unit } : {}),
    resources: (tracker.resources ?? []).map((entry) => ({ label: entry.label ?? '', value: entry.value ?? '' })),
  }));
}

export interface RuleErrorSummary {
  section: string;
  message: string;
  /** Part codes behind the group names the message uses. */
  parts?: Record<string, string[]>;
  hint?: string;
}

const MAX_CODES_PER_RULE_TERM = 12;
const POWER_RULE = 'POWER_VALIDATION';
const SUPPLY_SHORTFALL = /enough\b.*\bpower/i;
const HIGH_LINE_VOLTAGE = /^2\d\dV@AC$/;
const LOW_LINE_VOLTAGE = /^1\d\dV@AC$/;
const cleanRuleText = (text: string): string => text.replace(/\((?:REMOVETAG|T):[^)]*\)|\[T:\]|##/g, '');
const strings = (value: unknown): string[] => (Array.isArray(value) ? value : []).filter((entry) => typeof entry === 'string');

/** Rule errors DCSC attached to the configuration, including sections the website never shows but validation enforces. */
export function configurationRuleErrors(raw: RawConfiguration, index: ConfigIndex): RuleErrorSummary[] {
  const sources = [
    ...index.sections.flatMap(({ title, section }) => (section.errors ?? []).map((error) => ({ title, error }))),
    ...objectItems(raw.unSelectableCharacters).flatMap((section) => (Array.isArray(section['errors']) ? section['errors'] : [])
      .map((error: unknown) => ({ title: `${String(section['description'] ?? section['name'])} (hidden section)`, error }))),
  ];
  const summaries = sources.map(({ title, error }) => summarizeRuleError(title, error, raw, index));
  return [...new Map(summaries.map((summary) => [JSON.stringify([summary.section, summary.message]), summary])).values()];
}

/** One readable entry; DCSC messages carry ##markers##, internal tags and HTML. */
function summarizeRuleError(section: string, source: unknown, raw: RawConfiguration, index: ConfigIndex): RuleErrorSummary {
  const error = isObject(source) ? source : { message: source };
  const namedTerms = Object.entries(isObject(error['hoverMap']) ? error['hoverMap'] : {});
  const terms = namedTerms.flatMap(([term, members]) => {
    const codes = (Array.isArray(members) ? members : []).flatMap((member) =>
      isObject(member) && typeof member['featureCode'] === 'string' ? [member['featureCode']] : []);
    const isNamedInMessage = codes.length === 1 && term.includes(`[${codes[0]}]`);
    return codes.length === 0 || isNamedInMessage ? [] : [[cleanRuleText(term), codes.slice(0, MAX_CODES_PER_RULE_TERM)] as const];
  });
  return {
    section,
    message: shortDesc(cleanRuleText(String(error['message'] ?? 'DCSC rule error')), 600),
    ...(terms.length > 0 ? { parts: Object.fromEntries(terms) } : namedTerms.length === 0 ? coveredOptions(error, section, index) : {}),
    ...(error['errorType'] === POWER_RULE && SUPPLY_SHORTFALL.test(String(error['message'])) ? voltageHint(raw) : {}),
  };
}

/** Some rules name no parts: list the options they cover, or say which selected one they involve. */
function coveredOptions(error: Obj, sectionTitle: string, index: ConfigIndex): Pick<RuleErrorSummary, 'parts' | 'hint'> {
  const covered = strings(error['featureCode']).filter((code) => index.byCode.has(code));
  if (covered.length === 0) return {};
  const selected = covered.filter((code) => index.selected.has(code));
  return selected.length > 0
    ? { hint: `This rule involves ${selected.join(', ')}, which is selected. Add what it needs, or remove it.` }
    : { parts: { [sectionTitle]: covered.slice(0, MAX_CODES_PER_RULE_TERM) } };
}

/** Supplies deliver less at low line, so the check can fail on the default voltage alone. */
function voltageHint(raw: RawConfiguration): { hint?: string } {
  const { current, voltages } = inspectPowerControls(raw);
  const highLine = voltages.find((choice) => HIGH_LINE_VOLTAGE.test(choice.id));
  if (!highLine || !LOW_LINE_VOLTAGE.test(current.voltage ?? '')) return {};
  return { hint: `Checked at ${current.voltage}. If the site has 200-240V power, set ${highLine.id} with dcsc_power_set before choosing larger supplies.` };
}

export interface SessionSummary {
  session: string;
  revision: number;
  product: { code: string; description: string; type: string };
  currency: string;
  country: string;
  quantity: number;
  /** Price of one configured unit. Left out, like constraints, while DCSC still recalculates a launch. */
  totalPrice?: number | null;
  /** totalPrice x quantity — what the line actually costs. */
  extendedPrice?: number | null;
  priceType: 'LIST';
  /** Exact titles accepted by the `tab` filter. */
  tabs: string[];
  constraints?: Record<string, string>;
  note?: string;
}

/** L0 — what every tool returns as its header. */
export function projectSummary(opts: {
  sessionId: string;
  revision: number;
  raw: RawConfiguration;
  index: ConfigIndex;
  currency: string;
  country: string;
}): SessionSummary {
  const { raw, index } = opts;
  const quantity = raw.quantity ?? 1;
  const totalPrice = configurationListPrice(raw);

  return {
    session: opts.sessionId,
    revision: opts.revision,
    product: {
      code: raw.sliceCtoCode ?? 'unknown',
      description: shortDesc(raw.description ?? '', 120),
      type: raw.type ?? 'unknown',
    },
    currency: opts.currency,
    country: opts.country,
    quantity,
    priceType: 'LIST',
    tabs: index.tabs,
    ...(raw.awaitsRecalculation ? { note: 'DCSC is still pricing this launch. The next call that reads or changes it has the price.' } : {
      totalPrice,
      ...(quantity > 1 ? { extendedPrice: totalPrice === null ? null : round(totalPrice * quantity) } : {}),
      constraints: formatConstraints(projectConstraints(raw)),
    }),
  };
}

export interface TabSection {
  title: string;
  required?: true;
  /** At most one option can be selected. */
  single?: true;
  selected?: OptionRow[];
  /** How many options the section offers. */
  options: number;
}

export interface TabView {
  revision: number;
  currency: string;
  tab: string;
  tabSubtotal: number | null;
  /** By section id. */
  sections: Record<string, TabSection>;
}

/** L1 — sections with current selections inlined, but no feature lists. */
export function projectTab(opts: { revision: number; index: ConfigIndex; tab: string; currency: string }): TabView {
  const refs = opts.index.sections.filter(
    (s) => s.tab.toLowerCase() === opts.tab.toLowerCase(),
  );
  const subtotal = refs.some((ref) => ref.section.priceNotAvailable === true)
    ? null : round(refs.reduce((sum, ref) => sum + (availablePrice(ref.section.totalPrice) ?? 0), 0));

  return {
    revision: opts.revision,
    currency: opts.currency,
    tab: refs[0]?.tab ?? opts.tab,
    tabSubtotal: subtotal,
    sections: Object.fromEntries(refs.map((ref) => [ref.id, projectSection(ref, opts.index)])),
  };
}

function projectSection(ref: SectionRef, index: ConfigIndex): TabSection {
  const features = index.features.filter((f) => f.section === ref.id);
  const selected = features.filter((f) => f.selectedQty > 0);
  return {
    title: ref.title,
    ...(ref.section.required === true ? { required: true } : {}),
    ...(ref.section.singleEntry === true ? { single: true } : {}),
    ...(selected.length > 0 ? { selected: selected.map((f) => optionRow(f)) } : {}),
    options: features.length,
  };
}

export interface OptionRow {
  code: string;
  desc: string;
  price: number;
  /** Price difference from the part selected in the listed section. */
  delta?: number;
  sel?: number;
  max?: number;
  supply?: string;
  /** How many further sections offer this part on the same terms. */
  alsoIn?: number;
}

export interface OptionsView {
  revision: number;
  currency: string;
  total: number;
  offeredIn?: readonly object[];
  /** Rows by section id. */
  options: Record<string, OptionRow[]>;
  next?: { tool: string; arguments: Record<string, unknown> };
}

export type SupplyByCode = ReadonlyMap<string, string>;

function optionRow(f: ListedFeature, basis?: IndexedFeature, supply?: SupplyByCode): OptionRow {
  return {
    code: f.code,
    desc: shortDesc(f.description),
    price: round(f.unitPrice),
    ...(basis ? { delta: round(f.unitPrice - basis.unitPrice) } : {}),
    ...(f.selectedQty > 0 ? { sel: f.selectedQty } : {}),
    ...(f.max > 1 ? { max: f.max } : {}),
    ...(supply ? { supply: supply.get(f.code) ?? 'unknown' } : {}),
    ...(f.otherSections ? { alsoIn: f.otherSections.length } : {}),
  };
}

/**
 * L2 — one line per feature, grouped by section so the section is stated once.
 *
 * Trailing rows are dropped to fit the byte budget; `next` continues from the last row kept.
 */
export function projectOptions(opts: {
  sessionId: string;
  revision: number;
  currency: string;
  items: ListedFeature[];
  total: number;
  offset: number;
  limit: number;
  index: ConfigIndex;
  section?: string | undefined;
  query?: string | undefined;
  tab?: string | undefined;
  filter?: 'all' | 'selected' | 'selectable' | undefined;
  /** Where else a part this configuration lacks is offered. */
  offeredIn?: readonly object[] | undefined;
  supply?: SupplyByCode | undefined;
  maxBytes?: number | undefined;
}): OptionsView {
  const basis = opts.section
    ? opts.index.features.find((f) => f.section === opts.section && f.selectedQty > 0) : undefined;
  const rows = opts.items.map((f) => ({ section: f.section, row: optionRow(f, basis, opts.supply) }));

  const project = (count: number): OptionsView => {
    const options: Record<string, OptionRow[]> = {};
    for (const { section, row } of rows.slice(0, count)) (options[section] ??= []).push(row);
    const nextOffset = opts.offset + count;
    return {
      revision: opts.revision,
      currency: opts.currency,
      total: opts.total,
      ...(opts.offeredIn !== undefined ? { offeredIn: opts.offeredIn } : {}),
      options,
      ...(count > 0 && nextOffset < opts.total ? { next: { tool: 'dcsc_configuration_get', arguments: {
        session: opts.sessionId,
        view: 'options',
        ...(opts.query !== undefined ? { query: opts.query } : {}),
        ...(opts.tab !== undefined ? { tab: opts.tab } : {}),
        ...(opts.section !== undefined ? { section: opts.section } : {}),
        ...(opts.filter !== undefined && opts.filter !== 'all' ? { filter: opts.filter } : {}),
        ...(opts.supply ? { supply: true } : {}),
        limit: opts.limit,
        offset: nextOffset,
      } } } : {}),
    };
  };

  let count = rows.length;
  while (count > 1 && jsonBytes(project(count)) > (opts.maxBytes ?? PAGE_BYTE_BUDGET)) count--;
  return project(count);
}

export interface FeatureDetail extends Partial<Omit<FeatureSpecSummary, 'code'>> {
  code: string;
  section: string;
  /** Further sections that offer this part. */
  otherSections?: string[];
  min?: number;
  max: number;
  price: number;
  sel?: number;
  eccnRestricted?: true;
  attributes?: Record<string, string>;
}

/** L3 — full detail. Descriptions are never truncated here. */
export function projectFeatureDetail(
  index: ConfigIndex,
  raw: RawConfiguration,
  code: string,
): FeatureDetail | undefined {
  const hits = index.byCode.get(code) ?? [];
  const f = hits.find((hit) => hit.selectedQty > 0) ?? hits[0];
  if (!f) return undefined;

  const otherSections = hits.filter((hit) => hit !== f).map((hit) => hit.section);
  const attributes = findAttributes(raw, code);

  return {
    code: f.code,
    description: f.description,
    section: f.section,
    ...(otherSections.length > 0 ? { otherSections } : {}),
    ...(f.min > 0 ? { min: f.min } : {}),
    max: f.max,
    price: round(f.unitPrice),
    ...(f.selectedQty > 0 ? { sel: f.selectedQty } : {}),
    ...(f.eccnRestricted ? { eccnRestricted: true } : {}),
    ...(attributes ? { attributes } : {}),
  };
}

/** Attributes that only restate the code, price or description of the part. */
const isRestatedAttribute = (name: string): boolean => name.startsWith('#') || name === 'description';

/**
 * Pulls `attributeMap` straight from the raw tree.
 *
 * Attributes are dropped from list views but must never be unreachable: they
 * carry the decisive detail (a "P" suffix meaning single-socket-only, for
 * instance) that a summary would otherwise hide.
 */
function findAttributes(
  raw: RawConfiguration,
  code: string,
): Record<string, string> | undefined {
  for (const tab of raw.tabs ?? []) {
    for (const subTab of tab.subTabs ?? []) {
      for (const section of subTab.sections ?? []) {
        for (const feature of section.features ?? []) {
          if (feature.code !== code) continue;
          const map = feature.attributeMap;
          if (!map) return undefined;
          const out: Record<string, string> = {};
          for (const [k, v] of Object.entries(map)) {
            if (v != null && v !== '' && !isRestatedAttribute(k)) out[k] = v;
          }
          return Object.keys(out).length > 0 ? out : undefined;
        }
      }
    }
  }
  return undefined;
}
