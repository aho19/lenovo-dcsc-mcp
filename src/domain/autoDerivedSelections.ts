import type { RawConfiguration } from '../model/types.js';
import { type Obj, objectItems } from '../util/coerce.js';


export interface AutoDerivedSelectionProjection {
  configuration: RawConfiguration;
  /** Full server records are retained for the next derive/export. */
  autoDerivedResults: unknown[];
  applied: Array<{ recordId?: string | undefined; section: string; code: string; quantity: number }>;
}

function configurationId(configuration: RawConfiguration): string {
  return String(configuration.id ?? configuration.configurationId ?? '');
}

/**
 * Applies the SPA's export projection for accepted FC auto-derived records.
 *
 * DCSC returns the selected result with `derived:false` and separately returns
 * the authoritative auto-derived record. The browser keeps the record and
 * marks the exact existing section result as derived before its next export.
 * Unknown, invalid, overridden, cross-configuration, and unmatched records are
 * retained but never used to invent a selection.
 *
 * Only unselectable sections are marked: autoDerive drops a selectable part sent
 * as derived and, because the record says it was already added, never restores it.
 */
export function projectAutoDerivedSelections(
  source: RawConfiguration,
  recordsValue: unknown,
): AutoDerivedSelectionProjection {
  const configuration = structuredClone(source);
  const records = structuredClone(Array.isArray(recordsValue) ? recordsValue : []);
  const id = configurationId(configuration);
  const unselectableSections = objectItems(configuration.unSelectableCharacters);
  const applied: AutoDerivedSelectionProjection['applied'] = [];

  for (const record of objectItems(records)) {
    const derivePart = record['derivePart'];
    const feature = record['feature'];
    if (record['derivePartType'] !== 'FC' || record['invalid'] === true || record['override'] === true ||
        typeof derivePart !== 'object' || derivePart === null ||
        typeof feature !== 'object' || feature === null) continue;
    const part = derivePart as Obj;
    const featureObject = feature as Obj;
    const targetId = typeof part['targetWorkspaceId'] === 'string' ? part['targetWorkspaceId'] : '';
    const targets = Array.isArray(record['appliedConfigurations']) ? record['appliedConfigurations'] : [];
    const sectionName = typeof part['targetSectionName'] === 'string' ? part['targetSectionName'] : '';
    const code = typeof part['featureCode'] === 'string' ? part['featureCode'] : '';
    const quantity = part['quantity'];
    if (!id || targetId !== id || !targets.includes(id) || !sectionName || !code ||
        featureObject['code'] !== code || featureObject['type'] !== 'hardware' ||
        typeof quantity !== 'number' || !Number.isSafeInteger(quantity) || quantity <= 0) continue;

    const section = unselectableSections.find((candidate) => candidate['name'] === sectionName);
    const result = objectItems(section?.['results']).find((candidate) => candidate['code'] === code);
    if (!result) continue;
    result['derived'] = true;
    result['quantity'] = quantity;
    applied.push({
      ...(typeof record['id'] === 'string' ? { recordId: record['id'] } : {}),
      section: sectionName,
      code,
      quantity,
    });
  }

  return { configuration, autoDerivedResults: records, applied };
}
