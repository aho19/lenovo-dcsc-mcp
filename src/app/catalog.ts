import { browseCatalog, searchCatalogPage } from '../domain/catalog.js';
import { lacksNetworkDesign } from '../domain/context.js';
import { querySids } from '../domain/configId.js';
import { queryDiscoveryHelper, type DiscoveryAction } from '../domain/discoveryHelpers.js';
import { fetchUpstreamFeatureDetails, summarizeFeatureSpec, type FeatureSpecSummary } from '../domain/featureDetails.js';
import { fetchLocales } from '../domain/locale.js';
import {
  fetchSmartLfoRecommendation,
  fetchSubTabRecommendations,
  fetchSummaryRecommendations,
  type SummaryRecommendationPayload,
} from '../domain/recommendations.js';
import { fetchServicePortalCategories } from '../domain/services-catalog.js';
import {
  fetchCategoryDetail,
  fetchConvergedCatalog,
  fetchConvergedCategoryDetail,
  fetchLfoCodes,
  fetchLvrCatalog,
  fetchSpecialtyCatalog,
} from '../domain/specialtyCatalog.js';
import { projectCatalogBrowsePage } from '../model/catalogBrowsePage.js';
import { projectCatalogPage } from '../model/catalogPage.js';
import { projectJsonPage } from '../model/pagedJson.js';
import { shortDesc } from '../model/project.js';
import { PAGE_BYTE_BUDGET } from '../config/constants.js';
import { fitRows } from '../util/fitRows.js';
import { jsonBytes } from '../util/jsonBytes.js';
import { searchServiceProducts, searchSoftwareForProduct } from '../domain/standalone.js';
import { lookupParts, partSupplyStatus, pricingContext } from './standalone.js';
import { logger } from '../http/trace.js';
import { errorMessage } from '../util/coerce.js';
import { launchTree, modesContaining } from './launch.js';
import { serversWithAdapter } from './serversWithAdapter.js';
import { buildIndex, searchFeatures } from '../model/index.js';
import type { ConfigSession } from '../model/session.js';
import type { Runtime } from './runtime.js';

/** What DCSC reports for configure-to-order systems, whose price depends on the configuration. */
const PLACEHOLDER_PRICE = 0.01;
const LOCALE_LIST_DEFAULT_LIMIT = 20;
const SID_PAGE_DEFAULT = 10;
const SID_PAGE_MAX = 25;
const RAW_PAGE_DEFAULT = 20;
const SPECIALTY_ROWS_MAX = 50;
const SERVICE_PORTAL_CHILD_PREVIEW = 12;

export const CATEGORY_KINDS = [
  'detail', 'services', 'caseStudies', 'conditions', 'products', 'topChoiceCountry',
  'productFunctions', 'displayOrders', 'staticFeatures',
] as const;
export type CategoryKind = (typeof CATEGORY_KINDS)[number];

export async function settingsGet(rt: Runtime, args: { localeQuery?: string | undefined; limit?: number | undefined }) {
  const ctx = rt.newCtx();
  const modes = await rt.solutionModes(ctx);
  let locales: Record<string, unknown> | undefined;
  if (args.localeQuery !== undefined) {
    const needle = args.localeQuery.toLowerCase();
    const matches = (await fetchLocales(rt.http, ctx)).filter((l) => !l.countryInvalid && (
      !needle ||
      l.countryCode.toLowerCase().includes(needle) ||
      l.countryName.toLowerCase().includes(needle) ||
      l.currency.toLowerCase().includes(needle)));
    locales = {
      count: matches.length,
      items: matches.slice(0, args.limit ?? LOCALE_LIST_DEFAULT_LIMIT).map((l) => ({
        country: l.countryCode,
        name: l.countryName,
        currency: l.currency,
        geo: l.region,
        languages: l.languages.map((x) => x.languageCode),
        defaultLanguage: l.languages.find((x) => x.defaulted)?.languageCode ?? l.languages[0]?.languageCode,
      })),
    };
  }
  return { locale: rt.locale, withdrawnSince: rt.withdrawnSince ?? null,
    solutionModes: modes.map(info => ({ mode: info.mode, description: info.description, networkDesign: !lacksNetworkDesign(info) })), ...(locales ? { locales } : {}) };
}

const WITHDRAWN_SINCE_FORMAT = /^\d{4}-\d{2}-\d{2}$/;

export async function settingsSet(rt: Runtime, args: {
  country?: string | undefined; language?: string | undefined; withdrawnSince?: string | undefined;
}) {
  if (args.country === undefined && args.language !== undefined) throw new Error('language requires country.');
  if (args.withdrawnSince !== undefined && args.withdrawnSince !== '' && !WITHDRAWN_SINCE_FORMAT.test(args.withdrawnSince)) {
    throw new Error('withdrawnSince must be YYYY-MM-DD, or "" for available products only.');
  }
  const locale = args.country === undefined ? undefined : await rt.resolveLocale(rt.newCtx(), args.country, args.language);
  if (locale) rt.setLocale(locale);
  if (args.withdrawnSince !== undefined) rt.setWithdrawnSince(args.withdrawnSince || undefined);
  return {
    locale: rt.locale,
    withdrawnSince: rt.withdrawnSince ?? null,
    scope: 'process-default',
    persisted: false,
    priceType: 'LIST',
    note: 'Prices are anonymous LIST prices for the configured country/currency, not a quote.',
  };
}

interface Paging { offset?: number | undefined; limit?: number | undefined; path?: string[] | undefined }
interface Fingerprinted { expectedCatalogFingerprint?: string | undefined }

export type SearchArgs =
  | ({ kind: 'products'; query: string; type?: 'CTO' | 'LFO' | undefined;
      solutionMode?: string | undefined } & Paging & Fingerprinted)
  | ({ kind: 'tree'; categoryPath?: string[] | undefined;
      categoryOffset?: number | undefined; detailPath?: string[] | undefined; solutionMode?: string | undefined }
      & Omit<Paging, 'path'> & Fingerprinted)
  | ({ kind: 'parts'; query: string; types?: Array<'SOFTWARE' | 'SERVICE' | 'HARDWARE'> | undefined;
      mode?: 'CTO' | 'LFO' | undefined; includeSupplyStatus?: boolean | undefined; supplyStatusType?: string | undefined;
      solutionMode?: string | undefined } & Paging & Fingerprinted)
  | { kind: 'servers'; query: string; categoryPath?: string[] | undefined; offset?: number | undefined; solutionMode?: string | undefined }
  | ({ kind: 'preconfigured'; query?: string | undefined } & Paging & Fingerprinted)
  | ({ kind: 'sids'; categoryId: string; query?: string | undefined; tceFlag?: boolean | undefined } & Omit<Paging, 'path'>)
  | ({ kind: 'serviceProducts'; query: string; solutionMode?: string | undefined } & Paging & Fingerprinted)
  | ({ kind: 'software'; productCode: string; mode?: 'CTO' | 'LFO' | undefined; solutionMode?: string | undefined }
      & Paging & Fingerprinted)
  | ({ kind: 'specialty'; catalog?: 'lvr' | 'converged' | 'promotion' | undefined; categoryId?: string | undefined;
      subType?: 'hierarchies' | 'sid' | 'lfo' | 'option' | undefined; query?: string | undefined;
      solutionMode?: string | undefined } & Paging);

type SearchVariant<K extends SearchArgs['kind']> = Extract<SearchArgs, { kind: K }>;

function requireArg<T>(value: T | undefined, name: string, kind: string): T {
  if (value === undefined || value === '') throw new Error(`${name} is required for kind "${kind}".`);
  return value;
}

export async function searchCatalog(rt: Runtime, args: SearchArgs): Promise<unknown> {
  switch (args.kind) {
    case 'products': return searchProducts(rt, args);
    case 'tree': return browseTree(rt, args);
    case 'parts': return searchParts(rt, args);
    case 'servers': return serversWithAdapter(rt, { ...args, query: requireArg(args.query?.trim(), 'query', 'servers') });
    case 'preconfigured': return preconfiguredCodes(rt, args);
    case 'sids': return searchSids(rt, args);
    case 'specialty': return searchSpecialty(rt, args);
    case 'serviceProducts': return searchServices(rt, args);
    case 'software': return searchSoftware(rt, args);
  }
}

async function searchServices(rt: Runtime, args: SearchVariant<'serviceProducts'>) {
  const ctx = rt.newCtx();
  const solution = await rt.resolveSolution(ctx, args.solutionMode);
  const products = await searchServiceProducts(rt.http, { ...ctx, solution }, args.query ?? '');
  return projectCatalogPage({
    tool: 'dcsc_search', collection: 'products', context: ctx.locale,
    arguments: { kind: 'serviceProducts', query: args.query, solutionMode: solution.solutionMode },
    offset: args.offset ?? 0, limit: args.limit ?? 15, path: args.path,
    expectedCatalogFingerprint: args.expectedCatalogFingerprint,
    items: products.map(({ withdrawn, ...product }) => ({ ...product, ...(withdrawn ? { withdrawn } : {}) })),
    base: { solutionMode: solution.solutionMode, total: products.length },
  });
}

async function searchSoftware(rt: Runtime, args: SearchVariant<'software'>) {
  const productCode = requireArg(args.productCode, 'productCode', 'software');
  const mode = args.mode ?? 'CTO';
  const ctx = rt.newCtx();
  const solution = await rt.resolveSolution(ctx, args.solutionMode);
  const features = await searchSoftwareForProduct(rt.http, { ...ctx, solution }, productCode, mode);
  return projectCatalogPage({
    tool: 'dcsc_search', collection: 'software', context: ctx.locale,
    arguments: { kind: 'software', productCode, mode, solutionMode: solution.solutionMode },
    offset: args.offset ?? 0, limit: args.limit ?? 15, path: args.path,
    expectedCatalogFingerprint: args.expectedCatalogFingerprint,
    items: features.map(feature => ({
      code: feature.code, description: feature.description, path: feature.path, unitPrice: feature.unitPrice,
    })),
    base: { productCode, mode, solutionMode: solution.solutionMode,
      ...pricingContext(ctx.locale.country, ctx.locale.currency), total: features.length },
  });
}

const NO_PRODUCT_HINT = 'No product name or code matches in this solution mode. For a GPU or other adapter, kind servers lists the servers that offer it. For other components, use kind parts, or view options on a launched product.';
const PARTIAL_PRODUCT_HINT = 'No product matches every search term. These match only some of them.';

async function searchProducts(rt: Runtime, args: SearchVariant<'products'>) {
  const query = requireArg(args.query, 'query', 'products');
  const ctx = rt.newCtx();
  const includeWithdrawn = ctx.withdrawnSince !== undefined;
  const solution = await rt.resolveSolution(ctx, args.solutionMode);
  const catalog = await rt.catalog(ctx, solution);
  const page = searchCatalogPage(catalog, {
    query,
    ...(args.type !== undefined ? { type: args.type } : {}),
    includeWithdrawn,
    limit: Math.max(catalog.entries.length, 1),
    offset: 0,
  });
  const availability = await modesContaining(rt, ctx, page.items.map((h) => h.code));
  return projectCatalogPage({
    tool: 'dcsc_search', collection: 'products', context: { ...ctx.locale, withdrawnSince: ctx.withdrawnSince },
    arguments: { kind: 'products', query, type: args.type, solutionMode: solution.solutionMode },
    offset: args.offset ?? 0, limit: args.limit ?? 15, path: args.path,
    expectedCatalogFingerprint: args.expectedCatalogFingerprint,
    items: page.items.map((h) => ({
      code: h.code,
      type: h.type,
      description: h.description,
      ...(h.price !== undefined && h.price !== PLACEHOLDER_PRICE ? { listPrice: h.price } : {}),
      ...(h.withdrawn ? { withdrawn: true } : {}),
      availableIn: availability.get(h.code.toUpperCase()) ?? [],
    })),
    base: { solutionMode: solution.solutionMode, currency: ctx.locale.currency, country: ctx.locale.country,
      total: page.total,
      ...(page.total === 0 ? { hint: NO_PRODUCT_HINT } : page.matchedAllTerms ? {} : { hint: PARTIAL_PRODUCT_HINT }) },
  });
}

async function browseTree(rt: Runtime, args: SearchVariant<'tree'>) {
  const ctx = rt.newCtx();
  const includeWithdrawn = ctx.withdrawnSince !== undefined;
  const solution = await rt.resolveSolution(ctx, args.solutionMode);
  const catalog = await rt.catalog(ctx, solution);
  const result = browseCatalog(catalog, args.categoryPath ?? [], {
    offset: 0, limit: Math.max(catalog.entries.length, 1), includeWithdrawn,
  });
  return projectCatalogBrowsePage({
    tool: 'dcsc_search', context: { ...ctx.locale, withdrawnSince: ctx.withdrawnSince }, path: result.path,
    arguments: { kind: 'tree', categoryPath: result.path, solutionMode: solution.solutionMode },
    categories: result.children,
    products: result.products.map((p) => ({ code: p.code, type: p.type, description: p.description })),
    categoryOffset: args.categoryOffset ?? 0, productOffset: args.offset ?? 0, limit: args.limit ?? 25,
    detailPath: args.detailPath,
    expectedCatalogFingerprint: args.expectedCatalogFingerprint,
  });
}

async function searchParts(rt: Runtime, args: SearchVariant<'parts'>) {
  const keyword = requireArg(args.query, 'query', 'parts');
  const offset = args.offset ?? 0;
  const limit = args.limit ?? 20;
  const mode = args.mode ?? 'CTO';
  const { ctx, solution, items } = await lookupParts(rt, {
    keyword, mode,
    ...(args.types !== undefined ? { types: args.types } : {}),
    ...(args.expectedCatalogFingerprint !== undefined ? { expectedCatalogFingerprint: args.expectedCatalogFingerprint } : {}),
    ...(args.solutionMode !== undefined ? { solutionMode: args.solutionMode } : {}),
  });
  const projected = projectCatalogPage({
    tool: 'dcsc_search', collection: 'parts', context: ctx.locale,
    arguments: { kind: 'parts', query: keyword, types: args.types, mode, solutionMode: solution.solutionMode },
    offset, limit, path: args.path,
    expectedCatalogFingerprint: args.expectedCatalogFingerprint,
    items,
    base: {
      solutionMode: solution.solutionMode,
      ...pricingContext(rt.locale.country, rt.locale.currency),
      fetched: items.length,
    },
  });
  if (!args.includeSupplyStatus) return projected;
  const targetCode = items[0]?.code ?? keyword.trim();
  return { ...projected, supplyStatus: await partSupplyStatus(rt, ctx, targetCode, args.supplyStatusType ?? 'Option') };
}

async function preconfiguredCodes(rt: Runtime, args: SearchVariant<'preconfigured'>) {
  const result = await fetchLfoCodes(rt.http, await rt.ctxWithSolution());
  const fragment = args.query?.trim().toUpperCase() ?? '';
  const codes = result.lfoCodes.filter((code) => code.toUpperCase().includes(fragment));
  return projectCatalogPage({
    tool: 'dcsc_search', collection: 'codes', context: rt.locale,
    arguments: { kind: 'preconfigured', query: args.query },
    offset: args.offset ?? 0, limit: args.limit ?? 50, path: args.path,
    expectedCatalogFingerprint: args.expectedCatalogFingerprint,
    items: codes.map((code) => ({ code })),
    base: { total: codes.length },
  });
}

async function searchSids(rt: Runtime, args: SearchVariant<'sids'>) {
  const categoryId = requireArg(args.categoryId, 'categoryId', 'sids');
  const pageSize = Math.min(args.limit ?? SID_PAGE_DEFAULT, SID_PAGE_MAX);
  const offset = args.offset ?? 0;
  const pageIndex = Math.floor(offset / pageSize) + 1;
  const skip = offset - (pageIndex - 1) * pageSize;
  const result = await querySids(rt.http, {
    categoryId, pageIndex, pageSize, sidNumber: args.query, tceFlag: args.tceFlag,
  }, rt.newCtx());
  const continuation = (returned: number) => ({ tool: 'dcsc_search', arguments: {
    kind: 'sids', categoryId, query: args.query, tceFlag: args.tceFlag, offset: offset + returned, limit: pageSize } });
  const content = fitRows(result.content.slice(skip), (rows) => ({
    categoryId, pageIndex: result.number, totalElements: result.totalElements, returned: rows.length, content: rows,
    ...(offset + rows.length < result.totalElements ? { next: continuation(rows.length) } : {}),
  }));
  return content;
}

/** Returns a raw upstream value whole when it fits one page, otherwise pages it by path, offset and limit. */
function boundedRaw(tool: string, args: Record<string, unknown>, value: unknown, paging: Paging): unknown {
  if (paging.path === undefined && jsonBytes(value) <= PAGE_BYTE_BUDGET) return value;
  return projectJsonPage(value, { tool, arguments: args, path: paging.path ?? [], offset: paging.offset ?? 0, limit: paging.limit ?? RAW_PAGE_DEFAULT });
}

async function searchSpecialty(rt: Runtime, args: SearchVariant<'specialty'>) {
  const catalogKind = args.catalog ?? 'lvr';
  const offset = args.offset ?? 0;
  const limit = args.limit ?? 15;
  const ctx = rt.newCtx();
  const solution = await rt.resolveSolution(ctx, args.solutionMode);
  const resolvedCtx = { ...ctx, solution };
  const { path: _path, offset: _offset, limit: _limit, ...query } = args;
  const rawArguments = { ...query, solutionMode: solution.solutionMode };

  if (catalogKind === 'promotion') {
    const promo = await fetchSpecialtyCatalog(rt.http, resolvedCtx, {
      type: 'promotion', subType: args.subType, categoryId: args.categoryId,
    });
    return boundedRaw('dcsc_search', rawArguments, {
      catalog: 'promotion',
      subType: promo.type === 'promotion' ? promo.subType : 'hierarchies',
      data: (promo as { data: unknown }).data,
    }, args);
  }
  if (catalogKind === 'converged' && args.categoryId) {
    return boundedRaw('dcsc_search', rawArguments, {
      catalog: 'converged',
      categoryId: args.categoryId,
      detail: await fetchConvergedCategoryDetail(rt.http, resolvedCtx, args.categoryId),
    }, args);
  }
  const catalog = catalogKind === 'lvr'
    ? await fetchLvrCatalog(rt.http, resolvedCtx)
    : await fetchConvergedCatalog(rt.http, resolvedCtx);
  const matches = args.query ? searchCatalogPage(catalog, { query: args.query, offset: 0, limit: Math.max(catalog.entries.length, 1) }).items
    : catalog.entries;
  const window = matches.slice(offset, offset + Math.min(limit, SPECIALTY_ROWS_MAX));
  return fitRows(window, (entries) => ({
    catalog: catalogKind, total: matches.length, offset, limit, entries,
    ...(offset + entries.length < matches.length ? { next: { tool: 'dcsc_search', arguments: {
      ...rawArguments, offset: offset + entries.length, limit } } } : {}),
  }));
}

export type CategoryArgs =
  | ({ kind: 'detail'; categoryId: string; isTruScale?: boolean | undefined } & Paging)
  | ({ kind: 'services'; solutionMode?: string | undefined } & Paging)
  | ({ kind: 'caseStudies'; caseStudyId?: string | undefined } & Paging)
  | ({ kind: 'conditions'; categoryId: string } & Paging)
  | ({ kind: 'products'; categoryId: string; conditions?: string | undefined; pageNumber?: number | undefined;
      pageSize?: number | undefined; topChoice?: boolean | undefined } & Paging)
  | ({ kind: 'topChoiceCountry' } & Paging)
  | ({ kind: 'productFunctions' | 'displayOrders'; ctoCode: string } & Paging)
  | ({ kind: 'staticFeatures'; ctoCode: string; tab: string } & Paging);

const DISCOVERY_ACTIONS: Record<Exclude<CategoryKind, 'detail' | 'services'>, DiscoveryAction> = {
  caseStudies: 'caseStudies',
  conditions: 'subCategoryConditions',
  products: 'productListBySubCategory',
  topChoiceCountry: 'topChoiceCountry',
  productFunctions: 'productFunctions',
  displayOrders: 'displayOrders',
  staticFeatures: 'staticFeatures',
};

/** "Servers" > "Rack Server". DCSC answers a product list request for anything deeper with HTTP 500. */
const SUB_CATEGORY_DEPTH = 2;

export async function categoryInfo(rt: Runtime, args: CategoryArgs): Promise<unknown> {
  const { path, offset, limit, ...query } = args;
  const paging = { path, offset, limit };
  if (args.kind === 'services') return boundedRaw('dcsc_category', query, await servicePortalCategories(rt, args.solutionMode), paging);
  if (args.kind === 'detail') {
    const categoryId = requireArg(args.categoryId, 'categoryId', 'detail');
    const result = await fetchCategoryDetail(rt.http, await rt.ctxWithSolution(), { categoryId, isTruScale: args.isTruScale });
    const trimmed = limit === undefined ? result : {
      ...result,
      ...(Array.isArray(result.children) ? { children: result.children.slice(0, limit), totalChildren: result.children.length } : {}),
      ...(Array.isArray(result.products) ? { products: result.products.slice(0, limit), totalProducts: result.products.length } : {}),
      ...(Array.isArray(result.categories) ? { categories: result.categories.slice(0, limit), totalCategories: result.categories.length } : {}),
    };
    return boundedRaw('dcsc_category', { ...query, ...(limit !== undefined ? { limit } : {}) }, trimmed, paging);
  }
  if (args.kind === 'conditions' || args.kind === 'products') {
    const [, ...categoryPath] = requireArg(args.categoryId, 'categoryId', args.kind).split('@');
    if (args.kind === 'products' && categoryPath.length > SUB_CATEGORY_DEPTH) {
      throw new Error(`products lists a sub-category, and ${args.categoryId} is one product family. ` +
        `For its products call dcsc_search with kind "tree" and categoryPath ${JSON.stringify(categoryPath)}.`);
    }
  }
  if (args.kind === 'productFunctions' || args.kind === 'displayOrders' || args.kind === 'staticFeatures') requireArg(args.ctoCode, 'ctoCode', args.kind);
  if (args.kind === 'staticFeatures') requireArg(args.tab, 'tab', args.kind);
  const params: Record<string, unknown> = {
    ...('categoryId' in args ? { categoryId: args.categoryId } : {}),
    ...('ctoCode' in args ? { ctoCode: args.ctoCode } : {}),
    ...('caseStudyId' in args && args.caseStudyId !== undefined ? { id: args.caseStudyId } : {}),
    ...('tab' in args && args.tab !== undefined ? { tab: args.tab } : {}),
    ...('conditions' in args && args.conditions !== undefined ? { conditions: args.conditions } : {}),
    ...('pageNumber' in args && args.pageNumber !== undefined ? { pageNumber: args.pageNumber } : {}),
    ...('pageSize' in args && args.pageSize !== undefined ? { pageSize: args.pageSize } : {}),
    ...('topChoice' in args && args.topChoice !== undefined ? { topChoice: args.topChoice } : {}),
  };
  const raw = await queryDiscoveryHelper(rt.http, await rt.ctxEnsuringSolution(), { action: DISCOVERY_ACTIONS[args.kind], params });
  return boundedRaw('dcsc_category', query, raw, paging);
}

async function servicePortalCategories(rt: Runtime, solutionMode: string | undefined) {
  const ctx = rt.newCtx();
  const solution = await rt.resolveSolution(ctx, solutionMode);
  const root = await fetchServicePortalCategories(rt.http, { ...ctx, solution });
  if (!root) {
    return { categories: [], warning: 'DCSC returned no services portal categories for this locale/mode.' };
  }
  return {
    root: { id: root.id, title: root.title },
    categories: root.children.map((c) => ({
      id: c.id,
      title: c.title,
      description: c.description,
      childCount: c.children.length,
      children: c.children.slice(0, SERVICE_PORTAL_CHILD_PREVIEW).map((ch) => ({
        id: ch.id, title: ch.title, childCount: ch.children.length,
      })),
    })),
  };
}

function productCodeOf(rt: Runtime, handle: string | undefined): string | undefined {
  const session = handle ? rt.sessions.get(handle) : undefined;
  const raw = session?.raw.code;
  if (typeof raw === 'string' && raw) return raw;
  return session?.product.code || undefined;
}

/** A configuration's own locale and solution when a session is given, else the process defaults. */
async function recommendationCtx(rt: Runtime, handle: string | undefined, solutionMode: string | undefined) {
  const session = handle ? rt.sessions.get(handle) : undefined;
  if (session) return rt.newCtx({ locale: session.locale, solution: session.solution });
  const ctx = rt.newCtx();
  return { ...ctx, solution: await rt.resolveSolution(ctx, solutionMode) };
}

export async function subTabRecommendations(rt: Runtime, args: {
  session?: string | undefined; productCode?: string | undefined; mode?: string | undefined; solutionMode?: string | undefined;
}) {
  const code = args.productCode?.trim() || productCodeOf(rt, args.session);
  if (!code) throw new Error('Provide either a valid productCode or an active session.');
  const recommendations = await fetchSubTabRecommendations(rt.http, await recommendationCtx(rt, args.session, args.solutionMode), args.mode ?? 'CTO', code);
  return { productCode: code, count: recommendations.length, recommendations };
}

/** Supply and lifecycle of parts of a configuration. The first call loads every part it offers, which DCSC answers in one request. */
export async function featureSpecs(rt: Runtime, session: ConfigSession, codes: string[]): Promise<Map<string, FeatureSpecSummary>> {
  const { locale, solution, product } = session;
  const load = async (wanted: string[]) => {
    const details = await fetchUpstreamFeatureDetails(rt.http, rt.newCtx({ locale, solution }), product.code, session.id, wanted);
    if (details.length === 0) throw new Error(`DCSC returned no part details for ${product.code}.`);
    const found = new Map(details.map(detail => [detail.code, summarizeFeatureSpec(detail)]));
    return wanted.map(code => [code, found.get(code)] as const);
  };
  const key = JSON.stringify([locale, solution.solutionMode, product.code]);
  const known = await rt.featureSpecCache.get(key, async () => new Map(await load([...session.index.byCode.keys()])))
    .catch((err: unknown) => {
      logger().warn({ productCode: product.code, err: errorMessage(err) }, 'Loading supply for a whole product failed; asking per part');
      return new Map<string, FeatureSpecSummary | undefined>();
    });
  const unknown = [...new Set(codes)].filter(code => !known.has(code));
  if (unknown.length > 0) for (const [code, spec] of await load(unknown)) known.set(code, spec);
  return new Map(codes.flatMap(code => {
    const spec = known.get(code);
    return spec ? [[code, spec] as const] : [];
  }));
}

/** Loads supply while the agent decides what to look at. A failure surfaces on the first real lookup. */
export function preloadFeatureSpecs(rt: Runtime, session: ConfigSession): void {
  void featureSpecs(rt, session, []);
}

export interface OfferElsewhere {
  solutionMode: string;
  section: string;
  code: string;
  desc: string;
}

const OFFERS_PER_MODE = 2;

/** Looks for parts this configuration lacks in the other solution modes that sell the same product. */
export async function findInOtherModes(rt: Runtime, session: ConfigSession, queries: string[]): Promise<Map<string, OfferElsewhere[]>> {
  if (session.mode !== 'cto' || queries.length === 0) return new Map();
  const found = new Map<string, OfferElsewhere[]>(queries.map(query => [query, []]));
  const ctx = rt.newCtx({ locale: session.locale, solution: session.solution });
  const code = session.product.code;
  const modes = ((await modesContaining(rt, ctx, [code])).get(code.toUpperCase()) ?? []).filter(mode => mode !== session.solution.solutionMode);
  const indexes = await Promise.all(modes.map(async solutionMode => ({ solutionMode,
    index: buildIndex(await launchTree(rt, code, await rt.resolveSolution(ctx, solutionMode), ctx)) })));
  for (const query of queries) for (const { solutionMode, index } of indexes) {
    const match = searchFeatures(index, { query, limit: OFFERS_PER_MODE });
    if (match.matchedAllTerms) found.get(query)!.push(...match.items.map(item =>
      ({ solutionMode, section: item.section, code: item.code, desc: shortDesc(item.description) })));
  }
  return found;
}

export async function smartRecommendations(rt: Runtime, args: {
  type?: 'summary' | 'smart-lfo' | undefined; session?: string | undefined; ctoCode?: string | undefined;
  country?: string | undefined; solutionMode?: string | undefined;
}) {
  const resolvedCtx = await recommendationCtx(rt, args.session, args.solutionMode);

  if (args.type === 'smart-lfo') {
    const country = (args.country ?? resolvedCtx.locale.country ?? 'US').toUpperCase();
    const cto = args.ctoCode?.trim() || productCodeOf(rt, args.session);
    if (!cto) throw new Error('Provide either ctoCode or an active session for smart LFO recommendations.');
    return { type: 'smart-lfo', country, ctoCode: cto, result: await fetchSmartLfoRecommendation(rt.http, resolvedCtx, country, cto) };
  }

  let cto = args.ctoCode?.trim();
  let payload: SummaryRecommendationPayload = { selectedProductDataLists: [] };
  const session = args.session ? rt.sessions.get(args.session) : undefined;
  if (session) {
    cto ||= productCodeOf(rt, args.session);
    const features: Array<{ code: string; quantity?: number }> = [];
    for (const tab of session.raw.tabs ?? []) {
      for (const subTab of tab.subTabs ?? []) {
        for (const sec of subTab.sections ?? []) {
          for (const res of sec.results ?? []) {
            if (res.code) features.push({ code: res.code, quantity: res.quantity ?? 1 });
          }
        }
      }
    }
    payload = { selectedProductDataLists: [[{
      code: cto ?? 'CTO', id: session.id, quantity: session.raw.quantity ?? 1, features,
    }]] };
  } else if (!args.session && cto) {
    payload = { selectedProductDataLists: [[{ code: cto, quantity: 1 }]] };
  }
  return { type: 'summary', ctoCode: cto, result: await fetchSummaryRecommendations(rt.http, resolvedCtx, payload) };
}
