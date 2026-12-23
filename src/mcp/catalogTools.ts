import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import {
  CATEGORY_KINDS,
  type CategoryArgs,
  type SearchArgs,
  categoryInfo,
  searchCatalog,
  settingsGet,
  settingsSet,
} from '../app/catalog.js';
import type { DcscService } from './service.js';
import { guard } from './toolSupport.js';

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;

const SEARCH_KINDS = ['products', 'tree', 'parts', 'servers', 'preconfigured', 'sids', 'serviceProducts', 'software', 'specialty'] as const;

const paging = {
  offset: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).max(50).optional(),
  path: z.array(z.string()).optional().describe('From a continuation.'),
};

export function registerCatalogTools(server: McpServer, service: DcscService): void {

  server.registerTool(
    'dcsc_settings_get',
    {
      annotations: READ_ONLY,
      title: 'Get DCSC settings',
      description:
        'Returns the current country/language/currency and the available solution modes. Pass localeQuery (a country name, code or currency; empty for all) to list countries you can switch to.',
      inputSchema: {
        localeQuery: z.string().optional().describe('Filter countries, e.g. "Germany" or "EUR"; "" lists all.'),
        limit: z.number().int().min(1).max(50).optional().describe('Countries to list (default 20).'),
      },
    },
    async (args) => guard(() => settingsGet(service, args), 'dcsc_settings_get failed'),
  );

  server.registerTool(
    'dcsc_settings_set',
    {
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      title: 'Set DCSC country, language and withdrawn-since date',
      description:
        'Sets the default country, language and currency for later launches and searches, and the withdrawn-since date. Existing workspaces keep theirs.',
      inputSchema: {
        country: z.string().optional().describe('ISO country code, e.g. "US", "DE".'),
        language: z.string().optional().describe('Language code; defaults to the country default.'),
        withdrawnSince: z.string().optional().describe('YYYY-MM-DD: also list products withdrawn since then. "" for none.'),
      },
    },
    async (args) => guard(() => settingsSet(service, args), 'dcsc_settings_set failed'),
  );

  server.registerTool(
    'dcsc_search',
    {
      annotations: READ_ONLY,
      title: 'Search the DCSC catalog',
      description:
        'Searches the catalog by kind: products (name, model or code), tree (browse categories), parts (part number or keyword; fetched may be incomplete), servers (which servers offer a GPU or other PCI adapter), preconfigured (CTO/LFO codes), sids (reference SIDs of a categoryId), serviceProducts (products that take service packs), software (software for a productCode), specialty.',
      inputSchema: {
        kind: z.enum(SEARCH_KINDS),
        query: z.string().optional().describe('Required for products, parts and servers. preconfigured: part of a code.'),
        type: z.enum(['CTO', 'LFO']).optional().describe('products: configure-to-order or preconfigured only.'),
        solutionMode: z.string().optional(),
        categoryPath: z.array(z.string()).optional().describe('tree: e.g. ["Servers", "Rack Server"]; omit for the top level. servers: narrows the search.'),
        types: z.array(z.enum(['SOFTWARE', 'SERVICE', 'HARDWARE'])).min(1).optional().describe('parts'),
        mode: z.enum(['CTO', 'LFO']).optional().describe('parts, software: default CTO.'),
        includeSupplyStatus: z.boolean().optional().describe('parts: add supply status of the first match.'),
        supplyStatusType: z.string().optional().describe('parts: Option (default), CTO or LFO.'),
        categoryId: z.string().optional().describe('sids (required), specialty'),
        tceFlag: z.boolean().optional().describe('sids'),
        productCode: z.string().optional().describe('software: MT, CTO or LFO ID.'),
        catalog: z.enum(['lvr', 'converged', 'promotion']).optional().describe('specialty: default lvr.'),
        subType: z.enum(['hierarchies', 'sid', 'lfo', 'option']).optional().describe('specialty promotion.'),
        ...paging,
        categoryOffset: z.number().int().min(0).optional().describe('From a continuation.'),
        detailPath: z.array(z.string()).optional().describe('From a continuation.'),
        expectedCatalogFingerprint: z.string().optional().describe('From a continuation.'),
      },
    },
    async (args) => guard(() => searchCatalog(service, args as SearchArgs), 'dcsc_search failed'),
  );

  server.registerTool(
    'dcsc_category',
    {
      annotations: READ_ONLY,
      title: 'Open a DCSC category page',
      description:
        'Reads a category page or its helper data. conditions returns the filter string products accepts.',
      inputSchema: {
        kind: z.enum(CATEGORY_KINDS),
        categoryId: z.string().optional().describe('detail, conditions, products (required), e.g. "STG@Servers@Rack Server".'),
        ctoCode: z.string().optional().describe('productFunctions, displayOrders, staticFeatures (required).'),
        tab: z.string().optional().describe('staticFeatures (required): tab name.'),
        isTruScale: z.boolean().optional().describe('detail: TruScale reference solution routing.'),
        solutionMode: z.string().optional().describe('services'),
        caseStudyId: z.string().optional().describe('caseStudies: default all.'),
        conditions: z.string().optional().describe('products: filter from kind conditions.'),
        pageNumber: z.number().int().min(1).optional().describe('products: 1-based.'),
        pageSize: z.number().int().min(1).max(50).optional().describe('products'),
        topChoice: z.boolean().optional().describe('products'),
        ...paging,
      },
    },
    async (args) => guard(() => categoryInfo(service, args as CategoryArgs), 'dcsc_category failed'),
  );
}
