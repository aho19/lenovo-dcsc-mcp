import type { DcscHttpClient, RequestCtx } from '../http/request.js';
import { objectItems } from '../util/coerce.js';
import type { ReducedConfiguration, ReducedSection } from './reduce.js';

export const MEMORY_SECTION = 'MEMORY';
const POWER_SECTIONS: ReadonlySet<string> = new Set(['POWERSUPPLY', 'RACK_POWERCABLE']);

/** Sections the website never auto-corrects for a product, whoever chose their parts. */
export async function fetchUncorrectedSections(http: DcscHttpClient, ctoCode: string, ctx: RequestCtx): Promise<string[]> {
  const { raw } = await http.send({
    endpoint: 'auto_correct_sections', method: 'POST', path: '/cto/hardware/autoFix/config', query: { cto: ctoCode },
    requiresSolution: false, responseKind: 'json', timeoutClass: 'interactive', ctx,
  });
  return objectItems(raw).flatMap((section) => typeof section['characterName'] === 'string' ? [section['characterName']] : []);
}

const unitCount = (section: ReducedSection | undefined): number =>
  (section?.results ?? []).reduce((sum, result) => sum + result.quantity, 0);

/** DCSC's solver settles for one supply where the server had a redundant pair, so keep as many as there were. */
function withSupplyCountKept(before: ReducedSection | undefined, corrected: ReducedSection): ReducedSection {
  const [only, ...others] = corrected.results;
  if (!POWER_SECTIONS.has(corrected.name) || !only || others.length > 0 || unitCount(before) <= only.quantity) return corrected;
  return { ...corrected, results: [{ ...only, quantity: unitCount(before) }] };
}

/** The DIMM a launch comes with takes a slot next to the DIMMs chosen since, which fails the memory rules. */
export function withoutLaunchMemory(sections: ReducedSection[], chosenCodes: ReadonlySet<string>): ReducedSection[] {
  return sections.map((section) => {
    const chosen = section.results.filter((result) => chosenCodes.has(result.code));
    return section.name === MEMORY_SECTION && chosen.length > 0 ? { ...section, results: chosen } : section;
  });
}

/**
 * Runs DCSC's rule solver, as the website does before it recalculates a change: it adds, swaps or removes parts until
 * the rules hold, leaving `keptSections` alone. Undefined when there is nothing to correct or no valid combination.
 */
export async function solveRules(http: DcscHttpClient, ctx: RequestCtx, configuration: ReducedConfiguration,
  keptSections: string[]): Promise<ReducedSection[] | undefined> {
  const { raw } = await http.send({
    endpoint: 'auto_correct', method: 'POST', path: '/cto/hardware/autoFix', query: { configurationId: configuration.id },
    body: { kind: 'json', value: {
      cto: configuration.ctoCode,
      requiredSections: keptSections,
      currentSelections: configuration.sections.map(({ name, results }) => ({
        name, results: results.map(({ code, quantity }) => ({ featureCode: code, quantity })),
      })),
      delta: configuration.delta,
      showExpressMode: configuration.showExpressMode,
      selectedTceAudience: configuration.selectedTceAudience ?? null,
    } },
    requiresSolution: false, responseKind: 'json', timeoutClass: 'heavy', ctx,
  });
  const reply = raw as { autoFixResult?: string; sections?: ReducedSection[] } | null;
  if (reply?.autoFixResult !== 'FIX_SUCCESS' || !reply.sections?.length) return undefined;

  const previous = new Map(configuration.sections.map((section) => [section.name, section]));
  const corrected = reply.sections.map((section) => {
    const before = previous.get(section.name);
    const results = section.results.map((result) => {
      const known = before?.results.find(({ code }) => code === result.code);
      return known ? { ...result, ctoCode: known.ctoCode, optionCode: known.optionCode, description: known.description } : result;
    });
    return withSupplyCountKept(before, { ...section, results } as ReducedSection);
  });
  const correctedNames = new Set(corrected.map(({ name }) => name));
  // The reply holds every hardware section still in use, so a hardware section missing from it was emptied.
  return [...corrected, ...configuration.sections.filter(({ name, type }) => type !== 'hardware' && !correctedNames.has(name))];
}
