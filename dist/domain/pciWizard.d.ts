import type { RawConfiguration } from '../model/types.js';
import type { WireSection } from './dcscWire.js';
import { type Obj } from '../util/coerce.js';
export interface PciWizardRowChange {
    rowId: string;
    enabled?: boolean | undefined;
    slotCodes?: string[] | undefined;
}
/** One checkbox or slot click, as the website sends it. */
export type PciWizardChange = {
    optionId: string;
} & Partial<PciWizardRowChange>;
export interface PciWizardEdit {
    optionId: string;
    /** Applied in order; each is validated by DCSC against the result of the one before. */
    rows?: PciWizardRowChange[] | undefined;
}
/** Native initPciWizardOptions: retain catalog metadata and initialize UI selections. */
export declare function pciWizardOptions(raw: RawConfiguration): Obj[];
export declare function stagePciWizardChange(raw: RawConfiguration, change: PciWizardChange): {
    option: Obj;
    options: Obj[];
    operate?: 'add' | 'cancel';
};
/** Validation reallocates adapters; native UI retains slot/pricing metadata by lineNumber. */
export declare function acceptPciWizardValidation(option: Obj, response: unknown, operate?: 'add' | 'cancel'): Obj;
export declare function withPciWizardOption(raw: RawConfiguration, options: Obj[], option: Obj): RawConfiguration;
/** The SPA includes the physical-slot map on export, deliberately omitting it on derive. */
export declare function pciWizardWireFields(raw: RawConfiguration, purpose?: 'derive' | 'export'): Obj;
export declare function pciWizardSections(raw: RawConfiguration, sections: WireSection[]): WireSection[];
