import type { DcscHttpClient, RequestCtx } from '../http/request.js';
import type { ReducedConfiguration, ReducedSection } from './reduce.js';
export declare const MEMORY_SECTION = "MEMORY";
/** Sections the website never auto-corrects for a product, whoever chose their parts. */
export declare function fetchUncorrectedSections(http: DcscHttpClient, ctoCode: string, ctx: RequestCtx): Promise<string[]>;
/** The DIMM a launch comes with takes a slot next to the DIMMs chosen since, which fails the memory rules. */
export declare function withoutLaunchMemory(sections: ReducedSection[], chosenCodes: ReadonlySet<string>): ReducedSection[];
/**
 * Runs DCSC's rule solver, as the website does before it recalculates a change: it adds, swaps or removes parts until
 * the rules hold, leaving `keptSections` alone. Undefined when there is nothing to correct or no valid combination.
 */
export declare function solveRules(http: DcscHttpClient, ctx: RequestCtx, configuration: ReducedConfiguration, keptSections: string[]): Promise<ReducedSection[] | undefined>;
