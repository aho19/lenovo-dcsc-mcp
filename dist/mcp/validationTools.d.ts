import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { DcscService } from './service.js';
import { type Obj } from '../util/coerce.js';
/** Keeps ordinary validation results intact; an oversized one previews its messages and pages the rest from the saved job. */
export declare function projectValidationToolResult(full: Obj, options: {
    session: string;
    jobId: string;
}): Obj;
export declare function registerValidationTools(server: McpServer, service: DcscService): void;
