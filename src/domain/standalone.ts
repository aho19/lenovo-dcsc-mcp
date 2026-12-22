import { randomUUID } from 'node:crypto';

import type { DcscHttpClient, RequestCtx } from '../http/request.js';
import { finiteNumber, nonBlankString, type Obj, objectOrUndefined, requirePositiveSafeInteger } from '../util/coerce.js';
import { exportZipPath, type ExportZipPath } from './endpoints.js';


export type PartLookupType = 'SOFTWARE' | 'SERVICE' | 'HARDWARE';
export type PartLookupMode = 'CTO' | 'LFO';

export interface FindPartsInput {
  keyword: string;
  types?: readonly PartLookupType[] | undefined;
  mode: PartLookupMode;
}

export interface PartLookupHit {
  code: string;
  description: string;
  type: string;
  /** Complete object returned by /findpart. */
  raw: Obj;
}

export interface FindPartsResult {
  items: PartLookupHit[];
  /** Complete response returned by /findpart. */
  raw: unknown;
  /** DCSC exposes no verified total or cursor for this endpoint. */
  upstreamCompleteness: 'unknown';
}

export interface SoftwareCatalogPath {
  tab: string;
  subTab: string;
  section: string;
  subCategory?: string | undefined;
}

export interface StandaloneSoftwareFeature {
  code: string;
  softwareCode?: string | undefined;
  description: string;
  unitPrice?: number | undefined;
  priceNotAvailable: boolean;
  showPrice?: boolean | undefined;
  prices: unknown[];
  attributes: Obj;
  path: SoftwareCatalogPath;
  /** Complete catalog feature, including unmodeled availability and marketing metadata. */
  raw: Obj;
}

export interface StandaloneSoftwareSelection {
  id: string;
  kind: 'software';
  code: string;
  quantity: number;
  unitPrice?: number | undefined;
  totalPrice?: number | undefined;
  feature: StandaloneSoftwareFeature;
}

export interface StandaloneSoftwareState {
  kind: 'standalone-software';
  /** Response from POST /ctos/standalone_software/launch. */
  launchRaw: unknown;
  /** Response from GET /software/portal/launch. */
  portalRaw: unknown;
  /** Locally indexed view of the complete captured portal response. */
  features: StandaloneSoftwareFeature[];
  selections: StandaloneSoftwareSelection[];
}

export interface BrowseSoftwareInput {
  query?: string | undefined;
  path?: Partial<SoftwareCatalogPath> | undefined;
  offset?: number | undefined;
  limit?: number | undefined;
}

export interface BrowseSoftwareResult {
  items: StandaloneSoftwareFeature[];
  totalInFetchedCatalog: number;
  offset: number;
  limit: number;
  /** The launch endpoint has no verified pagination/total contract. */
  upstreamCompleteness: 'unknown';
}

export interface SelectSoftwareInput {
  code: string;
  quantity: number;
  /** Allows a store/session layer to supply its own durable identity. */
  id?: string | undefined;
}

export interface StandaloneSoftwareExportEnvelope {
  endpoint: ExportZipPath;
  data: Obj & { standaloneData: Obj[] };
  groups: Array<{
    name: string;
    parent: null;
    index: -1;
    products: Obj[];
  }>;
}

export interface ProductServiceSelection {
  code: string;
  quantity: number;
  description: string;
  type: string;
  characterName: string;
  section: string;
  sectionName: string;
  sectionDescription: string;
  /** Present on a newly selected feature; DCSC may omit it from authoritative prior results. */
  ctoCode?: string | undefined;
  /** Full selected feature from the current auto-derive graph. */
  rawFeature: Obj;
}

export interface ProductServiceOption {
  code: string;
  description: string;
  type: string;
  characterName: string;
  unitPrice?: number | undefined;
  preSelectedQuantity?: number | undefined;
  section: string;
  sectionName: string;
  sectionDescription: string;
  /** Full feature from the current auto-derive graph. */
  rawFeature: Obj;
}

export interface ProductServiceState {
  kind: 'product-bound-services';
  product: {
    code: string;
    quantity: number;
    description?: string | undefined;
  };
  subCategory: string;
  /** Complete response from /services/autoDerive. Replaced after each selection. */
  optionGraphRaw: unknown;
  /** Complete response from /service_pacs/:productCode. */
  catalogRaw: unknown;
  /** Typed view of the current option graph; preselection metadata is not selection state. */
  options: ProductServiceOption[];
  selections: ProductServiceSelection[];
  /** Exact request used for the most recent derive; required by service export. */
  lastDeriveRequest?: ServiceDeriveRequest | undefined;
  /** Complete response from /services/summaries. */
  summaryRaw?: unknown;
}

export interface LaunchProductServicesInput {
  productCode: string;
  productQuantity?: number | undefined;
  productDescription?: string | undefined;
  /** Captured anonymous portal flow uses "Point of Sale". */
  subCategory: string;
}

export interface SelectProductServiceInput {
  serviceCode: string;
  quantity: number;
}

export interface ServiceDeriveResult {
  code: string;
  ctoCode?: string | undefined;
  description: string;
  quantity: number;
  type: string;
  characterName: string;
}

export interface ServiceDeriveSection {
  description: string;
  source: string;
  name: string;
  type: 'servicesAndor';
  results: ServiceDeriveResult[];
}

export interface ServiceDeriveRequest {
  ctoCode: string;
  subCategory: string;
  sections: ServiceDeriveSection[];
  delta: {
    section: string;
    featureCode?: string | undefined;
    quantity?: number | undefined;
  };
}

export interface ProductServiceSummaryRequest {
  code: string;
  quantity: number;
  services: Array<{ serviceCode: string; quantity: number }>;
}

export interface ProductServiceExportEnvelope {
  endpoint: '/service_pacs/export';
  data: ProductServiceSummaryRequest[];
  serviceAndorRequest: ServiceDeriveRequest;
  fields: Record<string, string>;
}

/** Global part lookup. The result is intentionally not assigned a synthetic cursor or total. */
export async function findParts(
  http: DcscHttpClient,
  ctx: RequestCtx,
  input: FindPartsInput,
): Promise<FindPartsResult> {
  const keyword = input.keyword.trim();
  if (keyword === '') throw new Error('Part lookup keyword must not be empty.');
  const types = input.types ?? ['SOFTWARE', 'SERVICE', 'HARDWARE'];
  if (types.length === 0) throw new Error('Part lookup requires at least one type.');

  const response = await http.send({
    endpoint: 'findpart',
    method: 'GET',
    path: '/findpart',
    query: {
      keyword,
      type: types.join(','),
      mode: input.mode,
      controlExpressModal: true,
      serviceCto: true,
    },
    responseKind: 'json',
    timeoutClass: 'fast',
    ctx,
  });

  const items = Array.isArray(response.raw)
    ? response.raw.flatMap((value) => {
        const raw = objectOrUndefined(value);
        const code = nonBlankString(raw?.['code']);
        if (!raw || !code) return [];
        const type = String(raw['type'] ?? 'UNKNOWN').toUpperCase();
        return [
          {
            code,
            description: nonBlankString(raw['description']) ?? '',
            type,
            raw,
          } satisfies PartLookupHit,
        ];
      })
    : [];

  return { items, raw: response.raw, upstreamCompleteness: 'unknown' };
}

/** Fetches both software launch contracts concurrently and retains both complete responses. */
export async function launchStandaloneSoftware(
  http: DcscHttpClient,
  ctx: RequestCtx,
): Promise<StandaloneSoftwareState> {
  const [launch, portal] = await Promise.all([
    http.send({
      endpoint: 'standalone_software_launch',
      method: 'POST',
      path: '/ctos/standalone_software/launch',
      query: { controlExpressModal: true, serviceCto: true },
      responseKind: 'json',
      timeoutClass: 'heavy',
      ctx,
    }),
    http.send({
      endpoint: 'software_portal_launch',
      method: 'GET',
      path: '/software/portal/launch',
      query: { controlExpressModal: true, serviceCto: true },
      responseKind: 'json',
      timeoutClass: 'heavy',
      ctx,
    }),
  ]);

  return {
    kind: 'standalone-software',
    launchRaw: launch.raw,
    portalRaw: portal.raw,
    features: indexSoftwareFeatures(portal.raw),
    selections: [],
  };
}

/** The Software page's MT/CTO/LFO ID search: the software offered for one product (GET /software/portal/search/:code). */
export async function searchSoftwareForProduct(
  http: DcscHttpClient,
  ctx: RequestCtx,
  productCode: string,
  mode: 'CTO' | 'LFO',
): Promise<StandaloneSoftwareFeature[]> {
  const response = await http.send({
    endpoint: 'software_portal_search',
    method: 'GET',
    path: `/software/portal/search/${encodeURIComponent(productCode)}`,
    query: { mode: mode.toLowerCase(), serviceCto: true },
    responseKind: 'json',
    timeoutClass: 'heavy',
    ctx,
  });
  return indexSoftwareFeatures(response.raw);
}

/** Local browse over the complete response already fetched from DCSC. */
export function browseStandaloneSoftware(
  state: StandaloneSoftwareState,
  input: BrowseSoftwareInput = {},
): BrowseSoftwareResult {
  const offset = nonNegativeInteger(input.offset ?? 0, 'offset');
  const limit = requirePositiveSafeInteger(input.limit ?? 50, 'limit');
  const query = input.query?.trim().toLowerCase() ?? '';
  const path = input.path ?? {};
  const matches = state.features.filter((feature) => {
    if (query && !`${feature.code} ${feature.description}`.toLowerCase().includes(query)) {
      return false;
    }
    return (Object.keys(path) as Array<keyof SoftwareCatalogPath>).every((key) => {
      const expected = path[key];
      return expected === undefined || feature.path[key] === expected;
    });
  });
  return {
    items: matches.slice(offset, offset + limit),
    totalInFetchedCatalog: matches.length,
    offset,
    limit,
    upstreamCompleteness: 'unknown',
  };
}

/** Selects a software SKU locally. DCSC exposes no repricing call for this observed workflow. */
export function selectStandaloneSoftware(
  state: StandaloneSoftwareState,
  input: SelectSoftwareInput,
): StandaloneSoftwareState {
  const quantity = requirePositiveSafeInteger(input.quantity, 'quantity');
  const feature = uniqueByCode(state.features, input.code, 'software feature');
  const existing = state.selections.find((selection) => selection.code === input.code);
  const selection = softwareSelection(feature, quantity, existing?.id ?? input.id ?? randomUUID());
  return {
    ...state,
    selections: [
      ...state.selections.filter((candidate) => candidate.code !== input.code),
      selection,
    ],
  };
}

export function setStandaloneSoftwareQuantity(
  state: StandaloneSoftwareState,
  code: string,
  quantity: number,
): StandaloneSoftwareState {
  if (!state.selections.some((selection) => selection.code === code)) {
    throw new Error(`Standalone software ${code} is not selected.`);
  }
  return selectStandaloneSoftware(state, { code, quantity });
}

export function removeStandaloneSoftware(
  state: StandaloneSoftwareState,
  code: string,
): StandaloneSoftwareState {
  return { ...state, selections: state.selections.filter((selection) => selection.code !== code) };
}

/** Builds the captured /lfos/export_zip standaloneData and group envelope. */
export function buildStandaloneSoftwareExportEnvelope(
  state: StandaloneSoftwareState,
  baseData: Obj,
  groupName = 'Config 1',
): StandaloneSoftwareExportEnvelope {
  const standaloneData = state.selections.map((selection) => softwareExportItem(selection));
  const products = state.selections.map((selection) => ({
    ...softwareExportItem(selection),
    type: 'standalone',
    ...(selection.totalPrice !== undefined ? { price: selection.totalPrice } : {}),
    ...(selection.unitPrice !== undefined ? { unitPrice: selection.unitPrice } : {}),
    groupId: groupName,
  }));
  return {
    endpoint: exportZipPath('lfos'),
    data: { ...baseData, standaloneData },
    groups: [{ name: groupName, parent: null, index: -1, products }],
  };
}

/** Launches a product-bound service graph and its full service catalog concurrently. */
export async function launchProductServices(
  http: DcscHttpClient,
  ctx: RequestCtx,
  input: LaunchProductServicesInput,
): Promise<ProductServiceState> {
  const code = required(input.productCode, 'productCode');
  const subCategory = required(input.subCategory, 'subCategory');
  const quantity = requirePositiveSafeInteger(input.productQuantity ?? 1, 'productQuantity');
  const [derive, catalog] = await Promise.all([
    http.send({
      endpoint: 'standalone_services_launch',
      method: 'POST',
      path: '/services/autoDerive',
      body: { kind: 'json', value: { ctoCode: code, subCategory } },
      responseKind: 'json',
      timeoutClass: 'heavy',
      ctx,
    }),
    http.send({
      endpoint: 'service_pacs_product',
      method: 'GET',
      path: `/service_pacs/${encodeURIComponent(code)}`,
      query: { serviceCto: true },
      responseKind: 'json',
      timeoutClass: 'heavy',
      ctx,
    }),
  ]);

  return {
    kind: 'product-bound-services',
    product: {
      code,
      quantity,
      ...(input.productDescription ? { description: input.productDescription } : {}),
    },
    subCategory,
    optionGraphRaw: derive.raw,
    catalogRaw: catalog.raw,
    options: indexServiceOptions(derive.raw),
    selections: [],
  };
}

/** Refreshes selectable metadata while retaining the saved selection, request and summary price. */
export async function refreshProductServiceCatalog(
  http: DcscHttpClient,
  ctx: RequestCtx,
  state: ProductServiceState,
): Promise<ProductServiceState> {
  const fresh = await launchProductServices(http, ctx, {
    productCode: state.product.code,
    productQuantity: state.product.quantity,
    productDescription: state.product.description,
    subCategory: state.subCategory,
  });
  return {
    ...structuredClone(state),
    optionGraphRaw: fresh.optionGraphRaw,
    catalogRaw: fresh.catalogRaw,
    options: fresh.options,
  };
}

/** Posts the exact typed servicesAndor selection shape captured from the website. */
export async function selectProductService(
  http: DcscHttpClient,
  ctx: RequestCtx,
  state: ProductServiceState,
  input: SelectProductServiceInput,
): Promise<ProductServiceState> {
  const quantity = requirePositiveSafeInteger(input.quantity, 'quantity');
  const matches = state.options.filter((option) => option.code === input.serviceCode);
  if (matches.length === 0) {
    throw new Error(`Service ${input.serviceCode} is not in the current option graph.`);
  }
  if (matches.length > 1) {
    throw new Error(`Service ${input.serviceCode} is ambiguous in the current option graph.`);
  }
  const located = matches[0] as ProductServiceOption;

  const selection: ProductServiceSelection = {
    code: input.serviceCode,
    quantity,
    description: located.description,
    type: located.type,
    characterName: located.characterName,
    section: located.section,
    sectionName: located.sectionName,
    sectionDescription: located.sectionDescription,
    ctoCode: state.product.code,
    rawFeature: located.rawFeature,
  };
  const selections = [
    ...state.selections.filter((current) => !sameServiceChoiceFamily(current, selection)),
    selection,
  ];
  const request = buildServiceDeriveRequest(state, selections, selection);
  const response = await http.send({
    endpoint: 'standalone_services_select',
    method: 'POST',
    path: '/services/autoDerive',
    body: { kind: 'json', value: request },
    responseKind: 'json',
    timeoutClass: 'heavy',
    ctx,
  });
  const authoritativeSelections = indexServiceSelections(response.raw);
  return {
    ...state,
    optionGraphRaw: response.raw,
    options: indexServiceOptions(response.raw),
    selections: authoritativeSelections,
    lastDeriveRequest: request,
    summaryRaw: undefined,
  };
}

/** Removes one selected service using the quantity-zero website toggle contract. */
export async function removeProductService(
  http: DcscHttpClient,
  ctx: RequestCtx,
  state: ProductServiceState,
  serviceCode: string,
): Promise<ProductServiceState> {
  const selected = state.selections.find((selection) => selection.code === serviceCode);
  if (!selected) throw new Error(`Product service ${serviceCode} is not selected.`);
  const remaining = state.selections.filter((selection) => selection.code !== serviceCode);
  const request: ServiceDeriveRequest = {
    ctoCode: state.product.code,
    subCategory: state.subCategory,
    sections: buildServiceSections(remaining),
    delta: { section: selected.section },
  };
  const response = await http.send({
    endpoint: 'standalone_services_select',
    method: 'POST',
    path: '/services/autoDerive',
    body: { kind: 'json', value: request },
    responseKind: 'json',
    timeoutClass: 'heavy',
    ctx,
  });
  return {
    ...state,
    optionGraphRaw: response.raw,
    options: indexServiceOptions(response.raw),
    selections: indexServiceSelections(response.raw),
    lastDeriveRequest: request,
    summaryRaw: undefined,
  };
}

export function buildProductServiceSummaryRequest(
  state: ProductServiceState,
): ProductServiceSummaryRequest[] {
  return [
    {
      code: state.product.code,
      quantity: state.product.quantity,
      services: state.selections.map((selection) => ({
        serviceCode: selection.code,
        quantity: selection.quantity,
      })),
    },
  ];
}

/** Retrieves authoritative service pricing after explicit selection. */
export async function summariseProductServices(
  http: DcscHttpClient,
  ctx: RequestCtx,
  state: ProductServiceState,
): Promise<ProductServiceState> {
  if (state.selections.length === 0) throw new Error('Select at least one product service first.');
  const response = await http.send({
    endpoint: 'standalone_services_summaries',
    method: 'POST',
    path: '/services/summaries',
    body: { kind: 'json', value: buildProductServiceSummaryRequest(state) },
    responseKind: 'json',
    timeoutClass: 'heavy',
    ctx,
  });
  return { ...state, summaryRaw: response.raw };
}

/**
 * Builds the form fields captured from the anonymous service summary Save action.
 * The XML is restored through the typed standalone service import adapter.
 */
export function buildProductServiceExportEnvelope(
  state: ProductServiceState,
): ProductServiceExportEnvelope {
  if (!state.lastDeriveRequest || state.selections.length === 0) {
    throw new Error('A product service must be selected before export.');
  }
  const data = buildProductServiceSummaryRequest(state);
  return {
    endpoint: '/service_pacs/export',
    data,
    serviceAndorRequest: state.lastDeriveRequest,
    fields: serviceExportFields(data, JSON.stringify(state.lastDeriveRequest)),
  };
}

/** The 14 form fields every Services export button posts. */
function serviceExportFields(data: unknown, serviceAndorRequest: string): Record<string, string> {
  const integrationParams = {
    returnUrl: null,
    site: '',
    role: '',
    iad: false,
    error: null,
    context: '',
    serviceWithProductNumber: false,
  };
  return {
    data: JSON.stringify(data),
    crnId: '',
    userGeneratedConfigId: '',
    lfoCode: '',
    cancelDownload: 'false',
    multipleProductData: '',
    excelData: 'null',
    groups: '',
    integrationParams: JSON.stringify(integrationParams),
    image: '',
    user: '',
    'dcsc-isFromIntegration': 'false',
    serviceAndorRequest,
    uuid: '',
  };
}

export interface ServiceCatalogDownloadRequest {
  path: string;
  query: Record<string, string>;
  fields: Record<string, string>;
}

/**
 * The Services page Export button (one product's service catalog) and Download Catalog button
 * (the whole country catalog, which posts no service list).
 */
export function buildServiceCatalogDownload(input: {
  productCode?: string | undefined;
  serviceCodes: string[];
  country: string;
  downloadToken: number;
}): ServiceCatalogDownloadRequest {
  if (input.productCode !== undefined) {
    const services = input.serviceCodes.map((serviceCode) => ({ serviceCode, facets: '' }));
    return {
      path: `/service_pacs_download/${encodeURIComponent(input.productCode)}`,
      query: {},
      fields: serviceExportFields({ services }, ''),
    };
  }
  return {
    path: '/service_pacs_downloadV2',
    query: { download: input.country, country_or_regions: input.country, downloadToken: String(input.downloadToken) },
    fields: serviceExportFields({ services: [] }, ''),
  };
}

/** Service codes of one product's catalog, from GET /service_pacs/:productCode. */
export function serviceCatalogCodes(catalogRaw: unknown): string[] {
  const services = objectOrUndefined(catalogRaw)?.['services'];
  return Array.isArray(services)
    ? services.flatMap((service) => nonBlankString(objectOrUndefined(service)?.['code']) ?? [])
    : [];
}

function indexSoftwareFeatures(raw: unknown): StandaloneSoftwareFeature[] {
  const root = objectOrUndefined(raw);
  const out: StandaloneSoftwareFeature[] = [];
  for (const tab of objectArray(root?.['tabs'])) {
    for (const subTab of objectArray(tab['subTabs'])) {
      for (const section of objectArray(subTab['sections'])) {
        const subCategories = objectArray(section['subCategorys']);
        if (subCategories.length === 0) {
          appendSoftwareFeatures(out, objectArray(section['features']), tab, subTab, section);
        } else {
          for (const subCategory of subCategories) {
            appendSoftwareFeatures(out, objectArray(subCategory['features']), tab, subTab, section, subCategory);
          }
        }
      }
    }
  }
  return out;
}

function appendSoftwareFeatures(
  out: StandaloneSoftwareFeature[],
  features: Obj[],
  tab: Obj,
  subTab: Obj,
  section: Obj,
  subCategory?: Obj,
): void {
  for (const feature of features) {
    const code = nonBlankString(feature['code']);
    if (!code) continue;
    const unitPrice = finiteNumber(feature['unitPrice']);
    const showPrice = boolean(feature['showPrice']);
    out.push({
      code,
      ...(nonBlankString(feature['softwareCode']) ? { softwareCode: nonBlankString(feature['softwareCode']) } : {}),
      description: nonBlankString(feature['description']) ?? '',
      ...(unitPrice !== undefined ? { unitPrice } : {}),
      priceNotAvailable: boolean(feature['priceNotAvailable']) ?? false,
      ...(showPrice !== undefined ? { showPrice } : {}),
      prices: Array.isArray(feature['prices']) ? feature['prices'] : [],
      attributes: objectOrUndefined(feature['optionAttributes']) ?? {},
      path: {
        tab: label(tab),
        subTab: label(subTab),
        section: label(section),
        ...(subCategory ? { subCategory: label(subCategory) } : {}),
      },
      raw: feature,
    });
  }
}

function softwareSelection(
  feature: StandaloneSoftwareFeature,
  quantity: number,
  id: string,
): StandaloneSoftwareSelection {
  return {
    id,
    kind: 'software',
    code: feature.code,
    quantity,
    ...(feature.unitPrice !== undefined
      ? { unitPrice: feature.unitPrice, totalPrice: feature.unitPrice * quantity }
      : {}),
    feature,
  };
}

function softwareExportItem(selection: StandaloneSoftwareSelection): Obj {
  const feature = selection.feature.raw;
  return {
    id: selection.id,
    code: selection.code,
    quantity: selection.quantity,
    ...(selection.unitPrice !== undefined ? { price: selection.unitPrice } : {}),
    announceDate: feature['announceDate'] ?? null,
    description: selection.feature.description,
    prices: selection.feature.prices,
    type: 'software',
    showPrice: selection.feature.showPrice ?? true,
    withdrawnDate: feature['withdrawnDate'] ?? null,
    priceNotAvailable: selection.feature.priceNotAvailable,
    preSelectedQuantity: feature['preSelectedQuantity'] ?? 0,
    keyWord: feature['keyWord'] ?? null,
    inventory: feature['inventory'] ?? null,
  };
}

function indexServiceOptions(raw: unknown): ProductServiceOption[] {
  const root = objectOrUndefined(raw);
  const out: ProductServiceOption[] = [];
  for (const tab of objectArray(root?.['tabs'])) {
    for (const subTab of objectArray(tab['subTabs'])) {
      const subTabName = label(subTab);
      for (const section of objectArray(subTab['sections'])) {
        const name = nonBlankString(section['name']) ?? label(section);
        const description = subTabName || nonBlankString(section['description']) || name;
        const source = description.split('|')[0]?.trim() || description;
        const seen = new Set<string>();
        for (const feature of [
          ...objectArray(section['features']),
          ...objectArray(section['results']),
        ]) {
          const code = nonBlankString(feature['code']);
          if (!code || seen.has(code)) continue;
          seen.add(code);
          const unitPrice = finiteNumber(feature['unitPrice']);
          const preSelectedQuantity = finiteNumber(feature['preSelectedQuantity']);
          const type = nonBlankString(feature['type']) ?? '';
          out.push({
            code,
            description: nonBlankString(feature['description']) ?? '',
            type,
            characterName: nonBlankString(feature['characterName']) ?? type,
            ...(unitPrice !== undefined ? { unitPrice } : {}),
            ...(preSelectedQuantity !== undefined ? { preSelectedQuantity } : {}),
            section: source,
            sectionName: name,
            sectionDescription: description,
            rawFeature: feature,
          });
        }
      }
    }
  }
  return out;
}

/** Rebuilds selected service state from DCSC's authoritative derived section results. */
function indexServiceSelections(raw: unknown): ProductServiceSelection[] {
  const root = objectOrUndefined(raw);
  const out: ProductServiceSelection[] = [];
  for (const tab of objectArray(root?.['tabs'])) {
    for (const subTab of objectArray(tab['subTabs'])) {
      const subTabName = label(subTab);
      for (const section of objectArray(subTab['sections'])) {
        const sectionName = nonBlankString(section['name']) ?? label(section);
        const sectionDescription = subTabName || nonBlankString(section['description']) || sectionName;
        const source = sectionDescription.split('|')[0]?.trim() || sectionDescription;
        for (const result of objectArray(section['results'])) {
          const code = nonBlankString(result['code']);
          const quantity = finiteNumber(result['quantity']);
          if (!code || quantity === undefined || quantity <= 0) continue;
          const type = nonBlankString(result['type']) ?? '';
          const ctoCode = nonBlankString(result['ctoCode']);
          out.push({
            code,
            quantity,
            description: nonBlankString(result['description']) ?? '',
            type,
            characterName: nonBlankString(result['characterName']) ?? type,
            section: source,
            sectionName,
            sectionDescription,
            ...(ctoCode ? { ctoCode } : {}),
            rawFeature: result,
          });
        }
      }
    }
  }
  return out;
}

function sameServiceChoiceFamily(
  current: ProductServiceSelection,
  changed: ProductServiceSelection,
): boolean {
  if (current.code === changed.code) return true;
  if (current.section !== changed.section) return false;
  // DCSC's A-la-Carte columns are mutually exclusive base packages. Add-ons remain
  // independent across families but replace another term within the same family.
  if (changed.section === 'A la Carte') return true;
  if (changed.section === 'Add ons') {
    return current.sectionDescription === changed.sectionDescription;
  }
  return current.sectionName === changed.sectionName;
}

function buildServiceDeriveRequest(
  state: ProductServiceState,
  selections: ProductServiceSelection[],
  changed: ProductServiceSelection,
): ServiceDeriveRequest {
  return {
    ctoCode: state.product.code,
    subCategory: state.subCategory,
    sections: buildServiceSections(selections, changed.code),
    delta: {
      section: changed.section,
      featureCode: changed.code,
      quantity: changed.quantity,
    },
  };
}

function buildServiceSections(
  selections: ProductServiceSelection[],
  changedCode?: string,
): ServiceDeriveSection[] {
  const sections = new Map<string, ServiceDeriveSection>();
  for (const selection of selections) {
    let section = sections.get(selection.sectionName);
    if (!section) {
      section = {
        description: selection.sectionDescription,
        source: selection.section,
        name: selection.sectionName,
        type: 'servicesAndor',
        results: [],
      };
      sections.set(selection.sectionName, section);
    }
    section.results.push({
      code: selection.code,
      // The SPA serialises ctoCode only on the result being changed. Results
      // retained from the authoritative graph omit it, including removals.
      ...(selection.code === changedCode && selection.ctoCode
        ? { ctoCode: selection.ctoCode }
        : {}),
      description: selection.description,
      quantity: selection.quantity,
      type: selection.type,
      characterName: selection.characterName,
    });
  }
  return [...sections.values()];
}

function uniqueByCode<T extends { code: string }>(items: T[], code: string, kind: string): T {
  const matches = items.filter((item) => item.code === code);
  if (matches.length === 0) throw new Error(`Unknown ${kind} code: ${code}`);
  if (matches.length > 1) throw new Error(`Ambiguous ${kind} code: ${code}`);
  return matches[0] as T;
}

export interface ServiceProduct {
  code: string;
  type: string;
  description: string;
  withdrawn: boolean;
}

/** Products the Services page can attach service packs to (GET /service_pacs_product), filtered by code or description. */
export async function searchServiceProducts(
  http: DcscHttpClient,
  ctx: RequestCtx,
  query: string,
): Promise<ServiceProduct[]> {
  const response = await http.send({
    endpoint: 'service_pacs_product',
    method: 'GET',
    path: '/service_pacs_product',
    query: { serviceCto: true },
    responseKind: 'json',
    timeoutClass: 'heavy',
    ctx,
  });
  const needle = query.trim().toLowerCase();
  return objectArray(response.raw).flatMap((raw) => {
    const code = nonBlankString(raw['code']);
    if (!code) return [];
    const description = nonBlankString(raw['description']) ?? '';
    if (!`${code} ${description}`.toLowerCase().includes(needle)) return [];
    return [{ code, type: String(raw['type'] ?? ''), description, withdrawn: raw['withdrawn'] === true }];
  });
}

function objectArray(value: unknown): Obj[] {
  return Array.isArray(value)
    ? value.map((item) => objectOrUndefined(item)).filter((item): item is Obj => item !== undefined)
    : [];
}

function boolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function label(value: Obj): string {
  return nonBlankString(value['title']) ?? nonBlankString(value['description']) ?? nonBlankString(value['name']) ?? '';
}

function required(value: string, name: string): string {
  const trimmed = value.trim();
  if (trimmed === '') throw new Error(`${name} must not be empty.`);
  return trimmed;
}

function nonNegativeInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer.`);
  }
  return value;
}
