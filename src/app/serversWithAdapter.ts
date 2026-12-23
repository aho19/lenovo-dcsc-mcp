import type { CatalogEntry } from '../domain/catalog.js';
import { fetchOfferedAdapters, type OfferedAdapter } from '../domain/adapterOffers.js';
import { shortDesc } from '../model/project.js';
import { fitRows } from '../util/fitRows.js';
import type { Runtime } from './runtime.js';

/** Keeps one call near half a minute at the request pace, inside the per-call request budget and client timeouts. */
export const SERVERS_PER_CALL = 35;
const PARTS_PER_SERVER = 4;
const CONFIGURABLE_SERVERS = new Set(['server', 'node']);
const OFFER_NOTE = 'A listed part may need another base, riser or CPU than the preselected one. Launch the server and configure it to confirm.';
const NOTHING_FOUND_HINT = 'None of these servers lists the part among its adapters. HGX systems are named after their GPU, so also try kind products.';

interface Match { index: number; code: string; server: string; parts: Array<{ code: string; desc: string }>; moreParts?: number }

/** Servers whose adapter list has a part matching every term of the query. */
export async function serversWithAdapter(rt: Runtime, args: {
  query: string; categoryPath?: string[] | undefined; offset?: number | undefined; solutionMode?: string | undefined;
}) {
  const terms = args.query.toLowerCase().split(/\s+/).filter(Boolean);
  const ctx = rt.newCtx();
  const solution = await rt.resolveSolution(ctx, args.solutionMode);
  const categoryPath = args.categoryPath ?? ['Servers'];
  const servers = serversUnder((await rt.catalog(ctx, solution)).entries, categoryPath);
  if (servers.length === 0) throw new Error(`No configurable servers under ${JSON.stringify(categoryPath)}. Browse categories with kind tree.`);

  const offset = args.offset ?? 0;
  const batch = servers.slice(offset, offset + SERVERS_PER_CALL);
  const outcomes = await Promise.allSettled(batch.map(({ code }) => rt.offeredAdapters.get(
    JSON.stringify([ctx.locale, solution.solutionMode, code]), () => fetchOfferedAdapters(rt.http, { ...ctx, solution }, code))));
  const failures = outcomes.filter(outcome => outcome.status === 'rejected');
  if (batch.length > 0 && failures.length === batch.length) throw failures[0]!.reason;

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
      ...(failed.length > 0 ? { couldNotRead: failed } : {}),
      ...(rows.length > 0 ? { note: OFFER_NOTE } : { hint: NOTHING_FOUND_HINT }),
      ...(checkedUpTo < servers.length ? { next: { tool: 'dcsc_search', arguments: { kind: 'servers', query: args.query,
        ...(args.categoryPath ? { categoryPath: args.categoryPath } : {}), solutionMode: solution.solutionMode, offset: checkedUpTo } } } : {}),
    };
  });
}

function serversUnder(entries: CatalogEntry[], categoryPath: string[]): CatalogEntry[] {
  return entries.filter(entry => entry.type === 'CTO' && !entry.withdrawn && CONFIGURABLE_SERVERS.has(entry.hardwareType ?? '') &&
    categoryPath.every((name, depth) => entry.path[depth]?.toLowerCase() === name.toLowerCase()));
}

function matchingParts(adapters: OfferedAdapter[], terms: string[]): Array<{ code: string; desc: string }> {
  const parts = new Map<string, string>();
  for (const { code, description, section } of adapters) {
    const haystack = `${code} ${description} ${section}`.toLowerCase();
    if (terms.every(term => haystack.includes(term))) parts.set(code, shortDesc(description));
  }
  return [...parts].map(([code, desc]) => ({ code, desc }));
}
