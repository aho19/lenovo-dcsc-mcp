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
/** What a riser choice needs: each option's rows and slot codes, with every part named once. */
export declare function pciWizardChoices(raw: RawConfiguration): {
    available: boolean;
    options: {
        optionId: unknown;
        active: boolean;
        price: unknown;
        note: unknown;
        rows: {
            rowId: unknown;
            enabled: unknown;
            required?: boolean;
            adapter?: {};
            adapterType?: unknown;
            slots: {
                code: unknown;
                slot: unknown;
                section: unknown;
                selected?: boolean;
            }[];
        }[];
    }[];
    parts: Record<string, {
        desc: unknown;
        price: unknown;
    }>;
};
export declare function stagePciWizardChange(raw: RawConfiguration, change: PciWizardChange): {
    option: Obj;
    options: Obj[];
    operate?: 'add' | 'cancel';
};
/** Validation reallocates adapters; native UI retains slot/pricing metadata by lineNumber. */
export declare function acceptPciWizardValidation(option: Obj, response: unknown, operate?: 'add' | 'cancel'): Obj;
export declare function withPciWizardOption(raw: RawConfiguration, options: Obj[], option: Obj): RawConfiguration;
/** The slots an option fills, as changes the user made. */
export declare function pciWizardParts(option: Obj): Array<{
    section: string;
    code: string;
    quantity: number;
}>;
/** The SPA includes the physical-slot map on export, deliberately omitting it on derive. */
export declare function pciWizardWireFields(raw: RawConfiguration, purpose?: 'derive' | 'export'): Obj;
export declare function pciWizardSections(raw: RawConfiguration, sections: WireSection[]): WireSection[];
