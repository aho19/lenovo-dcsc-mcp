import { PAGE_BYTE_BUDGET } from '../config/constants.js';
import { logger } from '../http/trace.js';
import { resolveSection, searchFeatures } from '../model/index.js';
import { projectOptions, type OptionsView } from '../model/project.js';
import type { ConfigSession } from '../model/session.js';
import { errorMessage } from '../util/coerce.js';
import { jsonBytes } from '../util/jsonBytes.js';
import { featureSpecs, findInOtherModes, type OfferElsewhere } from './catalog.js';
import type { Runtime } from './runtime.js';

export const MAX_LOOKUPS = 8;

export interface OptionLookup {
  query?: string | string[] | undefined;
  section?: string | string[] | undefined;
  tab?: string | undefined;
  filter: 'all' | 'selected' | 'selectable';
  supply?: boolean | undefined;
  limit: number;
  offset: number;
}

function missingPartHint(session: ConfigSession, checkedOtherModes: boolean): string {
  const { solutionMode } = session.solution;
  if (session.reduced.showExpressMode) {
    return 'This configuration is in AI Express mode, which offers a subset of the parts. dcsc_configure expressMode false switches to Full Mode with all of them; the price can change.';
  }
  return `No option matches every search term in ${solutionMode} mode. ` + (checkedOtherModes
    ? 'offeredIn lists the other solution modes of this product that have the part: relaunch with that solutionMode. Codes already found stay the same. An empty list means no mode has it.'
    : 'Other solution modes could not be checked: dcsc_search kind products lists the modes of a product in availableIn.');
}

/** Lists the options of one configuration for a query, a section, or a list of either, within `maxBytes`. */
export async function lookUpOptions(rt: Runtime, session: ConfigSession, args: OptionLookup, maxBytes = PAGE_BYTE_BUDGET) {
  const { revision } = rt.sessions.getWorkspace(session.workspaceId)!;
  const { currency } = session.locale;
  const queries = [args.query].flat();
  const sections = [args.section].flat();
  if (queries.length > 1 && sections.length > 1) throw new Error('Pass a list for query or for section, not for both.');
  const lookups = queries.flatMap((query) => sections.map((wanted) => {
    const section = wanted && (resolveSection(session.index, wanted)?.id ?? wanted);
    return { query, section, found: searchFeatures(session.index, {
      ...(query !== undefined ? { query } : {}),
      ...(args.tab !== undefined ? { tab: args.tab } : {}),
      ...(section !== undefined ? { section } : {}),
      filter: args.filter, limit: args.limit, offset: args.offset,
    }) };
  }));
  const missing = queries.filter((query): query is string => query !== undefined &&
    !searchFeatures(session.index, { query, limit: 1 }).matchedAllTerms);
  const codes = lookups.flatMap(({ found }) => found.items.map((item) => item.code));
  const [specs, elsewhere] = await Promise.all([
    args.supply && codes.length > 0 ? featureSpecs(rt, session, codes) : [],
    findInOtherModes(rt, session, missing).catch((err: unknown) => {
      logger().warn({ err: errorMessage(err) }, 'Checking other solution modes failed');
      return new Map<string, OfferElsewhere[]>();
    }),
  ]);
  const supply = new Map([...specs].map(([code, spec]) => [code, spec.supply]));
  const list = ({ query, section, found }: (typeof lookups)[number], budget: number): OptionsView => projectOptions({
    sessionId: session.id, revision, currency, index: session.index,
    items: found.items, total: found.total, offset: found.offset, limit: found.limit,
    query, section, tab: args.tab, filter: args.filter, maxBytes: budget,
    offeredIn: query === undefined ? undefined : elsewhere.get(query),
    supply: args.supply ? supply : undefined,
  });
  const unknownSections = sections.filter((wanted) => wanted !== undefined && !resolveSection(session.index, wanted));
  const hints = [
    ...(missing.length > 0 ? [missingPartHint(session, elsewhere.size > 0)] : []),
    ...(unknownSections.length > 0 ? [`This configuration has no section ${unknownSections.join(', ')}: view options with a tab lists them.`] : []),
  ];
  const hint = hints.length > 0 ? { hint: hints.join(' ') } : {};
  if (lookups.length === 1) return { ...hint, ...list(lookups[0]!, maxBytes - jsonBytes(hint)) };
  const envelope = { revision, currency, ...hint };
  let remaining = maxBytes - jsonBytes({ ...envelope, results: [] });
  const results = lookups.map((entry, index) => {
    const label = queries.length > 1 ? { query: entry.query } : { section: entry.section };
    const { revision: _revision, currency: _currency, ...listed } = list(entry, Math.floor(remaining / (lookups.length - index)) - jsonBytes(label));
    const isOfferedElsewhere = (listed.offeredIn?.length ?? 0) > 0;
    const result = isOfferedElsewhere ? { ...label, total: listed.total, offeredIn: listed.offeredIn } : { ...label, ...listed };
    remaining -= jsonBytes(result);
    return result;
  });
  return { ...envelope, results };
}
