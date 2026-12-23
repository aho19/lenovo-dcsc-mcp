export declare const MAX_IMPORT_FILE_BYTES: number;
/** Rejects an exported CFXML that DCSC could never import again. */
export declare function assertExportImportable(xml: string): void;
/** Stops an upload DCSC would refuse, before it is sent. */
export declare function assertUploadable(content: string | Uint8Array, fileName: string): void;
