import { describe, expect, it } from 'vitest';

import {
  browseCatalog,
  flatten,
  searchCatalog,
  searchCatalogPage,
  type Catalog,
} from '../src/domain/catalog.js';
import { toSolutionContext, type SolutionModeInfo } from '../src/domain/context.js';
import { buildIndex, searchFeatures } from '../src/model/index.js';
import { projectOptions, projectSummary, projectTab } from '../src/model/project.js';
import type { RawConfiguration } from '../src/model/types.js';
import type { CategoryNode } from '../src/schemas/catalog.js';

const tree: CategoryNode[] = [
  {
    id: 'servers',
    name: 'Servers',
    products: [],
    children: [
      {
        id: 'rack',
        name: 'Rack Servers',
        products: Array.from({ length: 7 }, (_, i) => ({
          code: `SR${i}`,
          description: `ThinkSystem rack server ${i}`,
          type: 'CTO' as const,
          withdrawnDate: i === 6 ? '2000-01-01' : '2999-12-31',
        })),
      },
    ],
  },
];

const catalog: Catalog = { tree, entries: flatten(tree), fetchedAt: 1 };

describe('model names', () => {
  const products = ['ThinkSystem SR650 V4', 'ThinkSystem SR650 V3', 'ThinkSystem ST250 V3', 'ThinkSystem SR680a V3'];
  const models: Catalog = { tree: [], fetchedAt: 1, entries: flatten([{ id: 'rack', name: 'Servers', children: [],
    products: products.map((description, i) => ({ code: `7D0${i}`, description, type: 'CTO' as const })) }]) };
  const search = (query: string) => {
    const { items, matchedAllTerms } = searchCatalogPage(models, { query });
    return { found: items.map((item) => item.description), matchedAllTerms };
  };

  it.each(['SR650V4', 'sr650v4', 'SR650 V4'])('finds the model written as %s', (query) => {
    expect(search(query)).toEqual({ found: ['ThinkSystem SR650 V4'], matchedAllTerms: true });
  });

  it('never offers another model, and says when only some terms match', () => {
    expect(search('SR950 V3')).toEqual({ found: [], matchedAllTerms: false });
    expect(search('SR680 V3')).toEqual({ found: ['ThinkSystem SR680a V3'], matchedAllTerms: false });
    expect(search('SR650 storage')).toEqual({ found: ['ThinkSystem SR650 V4', 'ThinkSystem SR650 V3'], matchedAllTerms: false });
  });
});

describe('catalog pagination', () => {
  it('reports the true search total and enumerates pages without gaps', () => {
    const first = searchCatalogPage(catalog, { query: 'rack server', limit: 2 });
    const second = searchCatalogPage(catalog, {
      query: 'rack server',
      limit: 2,
      offset: first.offset + first.items.length,
    });
    const third = searchCatalogPage(catalog, {
      query: 'rack server',
      limit: 2,
      offset: second.offset + second.items.length,
    });

    expect(first.total).toBe(6);
    expect([...first.items, ...second.items, ...third.items].map((p) => p.code)).toEqual([
      'SR0',
      'SR1',
      'SR2',
      'SR3',
      'SR4',
      'SR5',
    ]);
  });

  it('keeps the original array helper compatible', () => {
    expect(searchCatalog(catalog, { query: 'rack server', limit: 2 }).map((p) => p.code)).toEqual([
      'SR0',
      'SR1',
    ]);
  });

  it('paginates direct products while retaining their true browse total', () => {
    const result = browseCatalog(catalog, ['Servers', 'Rack Servers'], {
      offset: 2,
      limit: 3,
    });

    expect(result.page).toEqual({ offset: 2, limit: 3, total: 6 });
    expect(result.products.map((p) => p.code)).toEqual(['SR2', 'SR3', 'SR4']);
  });
});

const modes: SolutionModeInfo[] = [
  { mode: 'General Purpose', masterSlices: ['GP'] },
  { mode: 'HPC and AI - Systems', masterSlices: ['HPCGP'] },
];

describe('solution mode resolution', () => {
  it('defaults only when the preferred mode is omitted', () => {
    expect(toSolutionContext(modes)).toEqual({
      solutionMode: 'General Purpose',
      masterSlices: ['GP'],
    });
    expect(toSolutionContext(modes, 'hpc and ai - systems').solutionMode).toBe(
      'HPC and AI - Systems',
    );
  });

  it('rejects an explicit unknown mode and lists valid values', () => {
    expect(() => toSolutionContext(modes, 'HPC and AI')).toThrowError(
      /Unknown solution mode.*General Purpose.*HPC and AI - Systems/,
    );
    expect(() => toSolutionContext(modes, '')).toThrowError(/Unknown solution mode/);
  });
});

const raw = {
  sliceCtoCode: 'TESTCTO1WW',
  description: 'Test server',
  type: 'CTO',
  quantity: 1,
  totalPrice: 100,
  tabs: [
    {
      title: 'Storage & Drives',
      subTabs: [
        {
          title: 'Drives',
          sections: [
            {
              name: 'FRONT_DRIVE',
              description: 'Front drives',
              results: [],
              features: Array.from({ length: 20 }, (_, i) => ({
                code: `DRIVE${String(i).padStart(2, '0')}`,
                description: `Fast rack drive ${i} ${'long description '.repeat(8)}`,
                min: 0,
                max: 8,
                unitPrice: i,
              })),
            },
          ],
        },
      ],
    },
  ],
} as unknown as RawConfiguration;

describe('option projections', () => {
  const index = buildIndex(raw);

  it('publishes stable selectors and a ready-to-use configure target', () => {
    const summary = projectSummary({
      sessionId: 'sess-1',
      revision: 1,
      raw,
      index,
      currency: 'USD',
      country: 'US',
    });
    const tab = projectTab({
      revision: 1,
      index,
      tab: 'Storage & Drives',
      currency: 'USD',
    });
    const found = searchFeatures(index, { query: 'rack drive', limit: 2 });
    const view = projectOptions({
      sessionId: 'sess-1',
      revision: 1,
      currency: 'USD',
      index,
      items: found.items,
      total: found.total,
      offset: found.offset,
      limit: found.limit,
      query: 'rack drive',
    });

    expect(summary.tabs).toEqual(['Storage & Drives']);
    expect(tab.tab).toBe('Storage & Drives');
    const unpriced = buildIndex({ ...raw, tabs: raw.tabs!.map(candidate => ({ ...candidate, subTabs: candidate.subTabs!.map(subTab => ({
      ...subTab, sections: subTab.sections!.map(section => ({ ...section, priceNotAvailable: true })) })) })) });
    expect(projectTab({ revision: 1, index: unpriced, tab: 'Storage & Drives', currency: 'USD' }).tabSubtotal).toBeNull();
    expect(tab.sections).toEqual({ 'storage-drives.front-drive': { title: 'Front drives', options: 20 } });
    expect(view.options['storage-drives.front-drive']![0]).toMatchObject({ code: 'DRIVE00' });
  });

  it('advances by the retained count and preserves every search selector', () => {
    const found = searchFeatures(index, {
      query: 'rack drive',
      tab: 'Storage & Drives',
      section: 'storage-drives.front-drive',
      filter: 'selectable',
      limit: 20,
    });
    const view = projectOptions({
      sessionId: 'sess-1',
      revision: 1,
      currency: 'USD',
      index,
      items: found.items,
      total: found.total,
      offset: found.offset,
      limit: found.limit,
      query: 'rack drive',
      tab: 'Storage & Drives',
      section: 'storage-drives.front-drive',
      filter: 'selectable',
      maxBytes: 2_000,
    });

    const listed = Object.values(view.options).flat().length;
    expect(listed).toBeGreaterThan(0);
    expect(listed).toBeLessThan(found.items.length);
    expect(view.next).toEqual({ tool: 'dcsc_configuration_get', arguments: {
      session: 'sess-1', view: 'options', query: 'rack drive', tab: 'Storage & Drives',
      section: 'storage-drives.front-drive', filter: 'selectable',
      offset: listed, limit: found.limit,
    } });
  });

  it('enumerates byte-trimmed pages exactly once', () => {
    const seen: string[] = [];
    let offset = 0;

    while (offset < index.features.length) {
      const found = searchFeatures(index, { query: 'rack drive', limit: 20, offset });
      const view = projectOptions({
        sessionId: 'sess-1',
        revision: 1,
        currency: 'USD',
        index,
        items: found.items,
        total: found.total,
        offset: found.offset,
        limit: found.limit,
        query: 'rack drive',
        maxBytes: 2_000,
      });

      const listed = Object.values(view.options).flat();
      expect(listed.length).toBeGreaterThan(0);
      seen.push(...listed.map((option) => option.code));
      offset += listed.length;
    }

    expect(seen).toEqual(Array.from({ length: 20 }, (_, i) => `DRIVE${String(i).padStart(2, '0')}`));
    expect(new Set(seen).size).toBe(20);
  });
});
