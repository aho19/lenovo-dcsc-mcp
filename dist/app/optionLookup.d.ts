import type { ConfigSession } from '../model/session.js';
import type { Runtime } from './runtime.js';
export declare const MAX_LOOKUPS = 8;
export interface OptionLookup {
    query?: string | string[] | undefined;
    section?: string | string[] | undefined;
    tab?: string | undefined;
    filter: 'all' | 'selected' | 'selectable';
    supply?: boolean | undefined;
    limit: number;
    offset: number;
}
/** Lists the options of one configuration for a query, a section, or a list of either, within `maxBytes`. */
export declare function lookUpOptions(rt: Runtime, session: ConfigSession, args: OptionLookup, maxBytes?: number): Promise<{
    revision: number;
    currency: string;
    total: number;
    offeredIn?: readonly object[];
    options: Record<string, import("../model/project.js").OptionRow[]>;
    next?: {
        tool: string;
        arguments: Record<string, unknown>;
    };
    hint: string;
} | {
    revision: number;
    currency: string;
    total: number;
    offeredIn?: readonly object[];
    options: Record<string, import("../model/project.js").OptionRow[]>;
    next?: {
        tool: string;
        arguments: Record<string, unknown>;
    };
    hint?: never;
} | {
    hint: string;
    revision: number;
    currency: string;
    results: ({
        query: string | undefined;
        section?: never;
        total: number;
        offeredIn: readonly object[] | undefined;
    } | {
        query?: never;
        section: string | undefined;
        total: number;
        offeredIn: readonly object[] | undefined;
    } | {
        total: number;
        offeredIn?: readonly object[];
        options: Record<string, import("../model/project.js").OptionRow[]>;
        next?: {
            tool: string;
            arguments: Record<string, unknown>;
        };
        query: string | undefined;
        section?: never;
    } | {
        total: number;
        offeredIn?: readonly object[];
        options: Record<string, import("../model/project.js").OptionRow[]>;
        next?: {
            tool: string;
            arguments: Record<string, unknown>;
        };
        query?: never;
        section: string | undefined;
    })[];
} | {
    hint?: never;
    revision: number;
    currency: string;
    results: ({
        query: string | undefined;
        section?: never;
        total: number;
        offeredIn: readonly object[] | undefined;
    } | {
        query?: never;
        section: string | undefined;
        total: number;
        offeredIn: readonly object[] | undefined;
    } | {
        total: number;
        offeredIn?: readonly object[];
        options: Record<string, import("../model/project.js").OptionRow[]>;
        next?: {
            tool: string;
            arguments: Record<string, unknown>;
        };
        query: string | undefined;
        section?: never;
    } | {
        total: number;
        offeredIn?: readonly object[];
        options: Record<string, import("../model/project.js").OptionRow[]>;
        next?: {
            tool: string;
            arguments: Record<string, unknown>;
        };
        query?: never;
        section: string | undefined;
    })[];
}>;
