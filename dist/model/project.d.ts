import type { ConfigIndex, ListedFeature } from './index.js';
import type { RawConfiguration } from './types.js';
import type { FeatureSpecSummary } from '../domain/featureDetails.js';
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
export declare function shortDesc(text: string, max?: number): string;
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
export declare function projectConstraints(raw: RawConfiguration): Constraint[];
/** Constraints on one line each, e.g. `Memory: "16/32 Slots"`. */
export declare function formatConstraints(constraints: Constraint[]): Record<string, string>;
export interface ResourceTrackerView {
    name: string;
    unit?: string | undefined;
    resources: Array<{
        label: string;
        value: string;
    }>;
}
/** The configurator's Resource Tracker panel: slot and bay occupancy exactly as DCSC reports it. */
export declare function projectResourceTrackers(raw: RawConfiguration): ResourceTrackerView[];
export interface ConfigurationError {
    tab: string;
    subTab: string;
    section: string;
    errors: unknown[];
}
/** The configurator's Show Errors list: rule errors DCSC attached to sections. */
export declare function projectConfigurationErrors(index: ConfigIndex): ConfigurationError[];
export interface RuleErrorSummary {
    section: string;
    message: string;
    /** Part codes behind the group names the message uses. */
    parts?: Record<string, string[]>;
}
/** One readable line per rule error; DCSC messages carry ##markers##, internal tags and HTML. */
export declare function summarizeRuleErrors(errors: ConfigurationError[]): RuleErrorSummary[];
export interface SessionSummary {
    session: string;
    revision: number;
    product: {
        code: string;
        description: string;
        type: string;
    };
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
export declare function projectSummary(opts: {
    sessionId: string;
    revision: number;
    raw: RawConfiguration;
    index: ConfigIndex;
    currency: string;
    country: string;
}): SessionSummary;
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
export declare function projectTab(opts: {
    revision: number;
    index: ConfigIndex;
    tab: string;
    currency: string;
}): TabView;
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
    next?: {
        tool: string;
        arguments: Record<string, unknown>;
    };
}
export type SupplyByCode = ReadonlyMap<string, string>;
/**
 * L2 — one line per feature, grouped by section so the section is stated once.
 *
 * Trailing rows are dropped to fit the byte budget; `next` continues from the last row kept.
 */
export declare function projectOptions(opts: {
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
}): OptionsView;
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
export declare function projectFeatureDetail(index: ConfigIndex, raw: RawConfiguration, code: string): FeatureDetail | undefined;
