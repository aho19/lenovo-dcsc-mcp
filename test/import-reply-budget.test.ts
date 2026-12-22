import { describe, expect, it } from 'vitest';

import { projectImport } from '../src/app/importExport.js';
import type { ImportResult } from '../src/app/serviceHelpers.js';
import { PAGE_BYTE_BUDGET } from '../src/config/constants.js';
import { jsonBytes } from '../src/util/jsonBytes.js';

function result(count: number): ImportResult {
  const sessions = Array.from({ length: count }, (_, index) => ({
    id: `sess_SWITCHCTO_${String(index).padStart(6, '0')}`,
    product: { code: index % 2 ? 'SWITCHA' : 'SWITCHB', description: 'A managed network switch with a long description' },
    raw: { quantity: 1, totalPrice: 1000 },
  }));
  return { workspaceId: 'ws_1', sessions, diagnostics: { missingParts: [], removedParts: [], replacedParts: [],
    eccnRestricted: false, warnings: [] } } as unknown as ImportResult;
}
const rt = { sessions: { getWorkspace: () => ({ revision: 1 }) } } as never;

describe('dcsc_import reply size', () => {
  it('keeps the full list for a small import', () => {
    const reply = projectImport(rt, result(3));
    expect(reply.configurations).toHaveLength(3);
    expect(reply.truncated).toBeUndefined();
  });

  it('summarises a large import by product instead of failing the budget', () => {
    const reply = projectImport(rt, result(80));
    expect(jsonBytes(reply)).toBeLessThanOrEqual(PAGE_BYTE_BUDGET);
    expect(reply.session).toBe('ws_1');
    expect(reply.importedConfigurations).toBe(80);
    expect(reply.configurations).toBeUndefined();
    const groups = reply.configurationsByProduct as Array<{ productCode: string; count: number; totalPrice: number }>;
    expect(groups.map(group => [group.productCode, group.count, group.totalPrice])).toEqual([
      ['SWITCHB', 40, 40000], ['SWITCHA', 40, 40000]]);
    expect(reply.truncated).toMatch(/import succeeded/);
  });
});
