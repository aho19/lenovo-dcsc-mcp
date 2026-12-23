import { fetchCatalog } from '../domain/catalog.js';
import { fetchFabricOptions } from '../domain/fabric.js';
import { fetchLocales, localeFromOption } from '../domain/locale.js';
import { defaultExportTypes } from '../domain/reduce.js';
import { fetchSolutionModes, lacksNetworkDesign, toSolutionContext } from '../domain/context.js';
import { MetadataCache } from '../files/metadataCache.js';
import { DcscHttpClient, RequestBudget } from '../http/request.js';
import { logger, newCorrId } from '../http/trace.js';
import { createPersistenceWriter, loadSessions } from '../session/persist.js';
import { SessionStore } from '../session/SessionStore.js';
export const CATALOG_TTL_MS = 24 * 60 * 60 * 1000;
const SUPPLY_TTL_MS = 60 * 60 * 1000;
const LAUNCH_TREE_TTL_MS = 10 * 60 * 1000;
/**
 * Time-boxed async cache that stores in-flight promises, so concurrent callers share one fetch and failures are not kept.
 * With `stored`, values also survive a restart; the name keeps the keys of different caches apart.
 */
export class AsyncTtlCache {
    ttlMs;
    stored;
    #entries = new Map();
    constructor(ttlMs, stored) {
        this.ttlMs = ttlMs;
        this.stored = stored;
    }
    get(key, load) {
        for (const [other, { at }] of this.#entries)
            if (!this.#isFresh(at))
                this.#entries.delete(other);
        const saved = this.peek(key);
        if (saved)
            return saved;
        const entry = { promise: load(), at: Date.now() };
        this.#entries.set(key, entry);
        entry.promise.then(value => this.stored?.files.write(this.#fileKey(key), { value, at: entry.at }), () => {
            if (this.#entries.get(key) === entry)
                this.#entries.delete(key);
        });
        return entry.promise;
    }
    /** A value already loaded, stored or loading; never fetches. */
    peek(key) {
        const hit = this.#entries.get(key);
        if (hit && this.#isFresh(hit.at))
            return hit.promise;
        const saved = this.stored?.files.read(this.#fileKey(key));
        if (!saved || !this.#isFresh(saved.at))
            return undefined;
        const promise = Promise.resolve(saved.value);
        this.#entries.set(key, { promise, at: saved.at });
        return promise;
    }
    #fileKey(key) {
        return `${this.stored?.name}|${key}`;
    }
    #isFresh(at) {
        return Date.now() - at < this.ttlMs;
    }
}
/**
 * Holds the pieces that outlive a single tool call: the HTTP client, the
 * long-TTL metadata caches, and the session store.
 */
const localeKey = (locale) => `${locale.country}|${locale.language}|${locale.currency}`;
export class Runtime {
    config;
    http;
    sessions = new SessionStore();
    mipCatalogCache = new Map();
    referencesCache = new AsyncTtlCache(CATALOG_TTL_MS);
    /** Postponed launch recalculations in progress, by configuration handle. */
    recalculations = new Map();
    /** Supply and lifecycle by product, then by part code; undefined marks a part DCSC returned nothing for. */
    featureSpecCache = new AsyncTtlCache(SUPPLY_TTL_MS);
    /** Products opened only to look for a part, kept so that launching them next needs no second request. */
    launchTrees = new AsyncTtlCache(LAUNCH_TREE_TTL_MS);
    /** The PCI tab of each server, by locale, solution mode and product. */
    offeredAdapters;
    /** Sections DCSC never auto-corrects, by product. */
    uncorrectedSections;
    #modes;
    #catalog;
    #fabric;
    #closing;
    #localeOverride;
    #withdrawnSince;
    constructor(config) {
        this.config = config;
        this.http = new DcscHttpClient(config);
        const files = new MetadataCache(config);
        this.#modes = new AsyncTtlCache(CATALOG_TTL_MS, { name: `modes|${config.host}`, files });
        this.#catalog = new AsyncTtlCache(CATALOG_TTL_MS, { name: `catalog|${config.host}`, files });
        this.offeredAdapters = new AsyncTtlCache(CATALOG_TTL_MS, { name: `adapters|${config.host}`, files });
        this.uncorrectedSections = new AsyncTtlCache(CATALOG_TTL_MS, { name: `uncorrected|${config.host}`, files });
        this.#fabric = new AsyncTtlCache(CATALOG_TTL_MS, { name: `fabric|${config.host}`, files });
        const persisted = loadSessions(this.sessions, config);
        this.sessions.setPersistenceWriter(createPersistenceWriter(config));
        if (persisted > 0) {
            logger().info({ workspaces: persisted }, 'Found persisted workspaces; they load on first use');
        }
    }
    get locale() {
        return this.#localeOverride ?? this.config.locale;
    }
    /** Overrides the process locale for subsequent newCtx/launch calls. */
    setLocale(locale) {
        this.#localeOverride = locale;
    }
    get withdrawnSince() {
        return this.#withdrawnSince;
    }
    /** Sets the website's "withdrawn since" date for subsequent catalog fetches; undefined means available only. */
    setWithdrawnSince(date) {
        this.#withdrawnSince = date;
    }
    /** A fresh request context with its own correlation id and request budget. */
    newCtx(overrides = {}) {
        return {
            corrId: newCorrId(),
            locale: overrides.locale ?? this.locale,
            withdrawnSince: this.#withdrawnSince,
            ...(overrides.solution !== undefined ? { solution: overrides.solution } : {}),
            budget: new RequestBudget(this.config.pacing.perToolRequestBudget),
        };
    }
    /** The caller's context, or a fresh one carrying the resolved solution. */
    async ctxWithSolution(ctx, preferredMode) {
        return ctx ?? this.newCtx({ solution: await this.resolveSolution(this.newCtx(), preferredMode) });
    }
    /** The caller's context if it already carries a solution, otherwise one that does. */
    async ctxEnsuringSolution(ctx) {
        return ctx?.solution
            ? ctx
            : this.newCtx({ ...(ctx ?? {}), solution: await this.resolveSolution(ctx ?? this.newCtx()) });
    }
    async solutionModes(ctx) {
        return this.#modes.get(localeKey(ctx.locale), () => fetchSolutionModes(this.http, ctx));
    }
    /** Whether a mode is known to lack Auto-Connect and network preferences. Reads what is loaded and never fetches. */
    async lacksNetworkDesign({ solution, locale }) {
        const info = (await this.#modes.peek(localeKey(locale)))?.find(({ mode }) => mode === solution.solutionMode);
        return info !== undefined && lacksNetworkDesign(info);
    }
    /** The export types the website offers for a solution mode. */
    async defaultExportTypes(solution) {
        const info = (await this.solutionModes(this.newCtx())).find(mode => mode.mode === solution.solutionMode);
        return defaultExportTypes(info?.websiteFunctions);
    }
    /** Resolves the solution context, fetching modes if they are not cached. */
    async resolveSolution(ctx, preferred) {
        const modes = await this.solutionModes(ctx);
        return toSolutionContext(modes, preferred);
    }
    /**
     * Resolves a country (and optional language) against /locales into a Locale.
     * Does not mutate server config; callers pass the result into newCtx/launch.
     */
    async resolveLocale(ctx, countryCode, languageCode) {
        const locales = await fetchLocales(this.http, ctx);
        const match = locales.find((l) => l.countryCode.toUpperCase() === countryCode.toUpperCase() && !l.countryInvalid);
        if (!match) {
            const sample = locales
                .filter((l) => !l.countryInvalid)
                .slice(0, 12)
                .map((l) => l.countryCode)
                .join(', ');
            throw new Error(`Unknown or invalid country "${countryCode}". Examples: ${sample}${locales.length > 12 ? ', …' : ''}.`);
        }
        return localeFromOption(match, languageCode);
    }
    async catalog(ctx, solution) {
        const key = `${localeKey(ctx.locale)}|${solution.solutionMode}|${ctx.withdrawnSince ?? ''}`;
        return this.#catalog.get(key, () => fetchCatalog(this.http, { ...ctx, solution }));
    }
    /**
     * The fabric vocabulary: network topologies, node roles and storage switches.
     *
     * Cached for the same reason the catalog is — these lists change on Lenovo's
     * release cadence, not within a session.
     */
    async fabricOptions(ctx, solution) {
        const key = `${localeKey(ctx.locale)}|${solution.solutionMode}`;
        return this.#fabric.get(key, () => fetchFabricOptions(this.http, { ...ctx, solution }));
    }
    get isClosing() {
        return this.#closing !== undefined;
    }
    close() {
        this.#closing ??= (async () => {
            await this.sessions.drain();
            await this.http.close();
            await this.sessions.drain();
        })();
        return this.#closing;
    }
}
/** Workspace-wide mutations compare the workspace revision even for configuration handles. */
export function workspaceId(rt, handle) {
    const workspace = rt.sessions.getWorkspace(handle);
    if (!workspace)
        throw new Error(`Session / Workspace ${handle} not found`);
    return workspace.id;
}
//# sourceMappingURL=runtime.js.map