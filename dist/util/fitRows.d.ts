/** Keeps the longest prefix of rows whose projection fits one page. */
export declare function fitRows<T>(rows: T[], project: (rows: T[]) => Record<string, unknown>): Record<string, unknown>;
