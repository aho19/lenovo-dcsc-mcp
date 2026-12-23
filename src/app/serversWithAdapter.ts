import type { CatalogEntry } from '../domain/catalog.js';
import { fetchOfferedAdapters, type OfferedAdapter } from '../domain/adapterOffers.js';
import { DcscError, type DcscErrorKind } from '../http/errors.js';
import { shortDesc } from '../model/project.js';
import { fitRows } from '../util/fitRows.js';
import type { Runtime } from './runtime.js';

/** Keeps one call near half a minute at the request pace, inside the per-call request budget and client timeouts. */
export const SERVERS_PER_CALL = 35;
const PARTS_PER_SERVER = 4;
const CONFIGURABLE_SERVERS = new Set(['server', 'node']);
const OFFER_NOTE = 'max is the most one server takes. A listed part may need another base, riser or CPU than the preselected one, and GPU-Ready means prepared for the GPU without including it. Launch the server and configure it to confirm.';
const NOTHING_FOUND_HINT = 'No server checked here lists the part among its adapters. HGX systems are named after their GPU, so also try kind products.';
const UNREAD_NOTE = 'DCSC refused the adapter lists in couldNotRead, so those servers may still offer the part. Repeat this call to retry only them.';
/** DCSC answered badly for one product. Any other failure, such as throttling, would hit every remaining server too. */
const SINGLE_SERVER_FAILURES = new Set<DcscErrorKind>(['validation', 'ambiguous_state', 'contract_drift']);
/** "L4" must not match "L40S", and "T4" must not match "X710-T4L", while "25G" may match "25GbE". */
const MODEL_TERM = /^[a-z]+\d+[a-z]*$/;

interface OfferedPart { code: string; desc: string; max?: number }
interface Match { index: number; code: string; server: string; parts: OfferedPart[]; moreParts?: number }

/** Servers whose adapter list has a part matching every term of the query. */
export async function serversWithAdapter(rt: Runtime, args: {
  query: string; categoryPath?: string[] | undefined; offset?: number | undefined; solutionMode?: string | undefined;
}) {
  const terms = args.query.toLowerCase().split(/\s+/).filter(Boolean);
  const ctx = rt.newCtx();
  const solution = await rt.resolveSolution(ctx, args.solutionMode);
  const categoryPath = args.categoryPath ?? ['Servers'];
  const servers = serversUnder((await rt.catalog(ctx, solution)).entries, categoryPath, ctx.withdrawnSince !== undefined);
  if (servers.length === 0) throw new Error(`No configurable servers under ${JSON.stringify(categoryPath)}. Browse categories with kind tree.`);

  const offset = args.offset ?? 0;
  if (offset >= servers.length) throw new Error(`offset ${offset} is past the last of ${servers.length} servers.`);
  const batch = servers.slice(offset, offset + SERVERS_PER_CALL);
  const outcomes = await Promise.allSettled(batch.map(({ code }) => rt.offeredAdapters.get(
    JSON.stringify([ctx.locale, solution.solutionMode, code]), () => fetchOfferedAdapters(rt.http, { ...ctx, solution }, code))));
  const failures = outcomes.flatMap(outcome => outcome.status === 'rejected' ? [outcome.reason as unknown] : []);
  const general = failures.find(error => !(error instanceof DcscError && SINGLE_SERVER_FAILURES.has(error.kind)));
  if (general !== undefined) throw general;
  if (failures.length === batch.length) throw failures[0];

  const unread: Array<{ index: number; code: string }> = [];
  const matches = outcomes.flatMap((outcome, position): Match[] => {
    const { code, path } = batch[position]!;
    const index = offset + position;
    if (outcome.status === 'rejected') {
      unread.push({ index, code });
      return [];
    }
    const parts = matchingParts(outcome.value, terms);
    if (parts.length === 0) return [];
    return [{ index, code, server: path.at(-1) ?? code, parts: parts.slice(0, PARTS_PER_SERVER),
      ...(parts.length > PARTS_PER_SERVER ? { moreParts: parts.length - PARTS_PER_SERVER } : {}) }];
  });

  return fitRows(matches, rows => {
    const checkedUpTo = rows.length < matches.length ? matches[rows.length]!.index : offset + batch.length;
    const failed = unread.filter(({ index }) => index < checkedUpTo).map(({ code }) => code);
    return {
      solutionMode: solution.solutionMode, serversTotal: servers.length, checked: { from: offset, to: checkedUpTo },
      servers: rows.map(({ index: _index, ...row }) => row),
      ...(failed.length > 0 ? { couldNotRead: failed, unreadNote: UNREAD_NOTE } : {}),
      ...(rows.length > 0 ? { note: OFFER_NOTE } : { hint: NOTHING_FOUND_HINT }),
      ...(checkedUpTo < servers.length ? { next: { tool: 'dcsc_search', arguments: { kind: 'servers', query: args.query,
        ...(args.categoryPath ? { categoryPath: args.categoryPath } : {}), solutionMode: solution.solutionMode, offset: checkedUpTo } } } : {}),
    };
  });
}

function serversUnder(entries: CatalogEntry[], categoryPath: string[], includeWithdrawn: boolean): CatalogEntry[] {
  return entries.filter(entry => entry.type === 'CTO' && (includeWithdrawn || !entry.withdrawn) && CONFIGURABLE_SERVERS.has(entry.hardwareType ?? '') &&
    categoryPath.every((name, depth) => entry.path[depth]?.toLowerCase() === name.toLowerCase()));
}

function matchingParts(adapters: OfferedAdapter[], terms: string[]): OfferedPart[] {
  const matchers = terms.map(term => MODEL_TERM.test(term)
    ? (text: string) => text.split(/[^a-z0-9]+/).includes(term) : (text: string) => text.includes(term));
  const parts = new Map<string, OfferedPart>();
  for (const { code, description, section, max } of adapters) {
    const haystack = `${code} ${description} ${section}`.toLowerCase();
    if (matchers.every(matches => matches(haystack))) parts.set(code, { code, desc: shortDesc(description), ...(max !== undefined ? { max } : {}) });
  }
  return [...parts.values()];
}
