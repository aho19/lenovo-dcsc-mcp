import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { ConfigSchema } from '../src/config/schema.js';
import { reduceConfiguration } from '../src/domain/reduce.js';
import type { RawConfiguration } from '../src/model/types.js';
import { createPersistenceWriter, loadSessions } from '../src/session/persist.js';
import { SessionStore, type CreateSessionInput } from '../src/session/SessionStore.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function sharedFolder() {
  const root = mkdtempSync(join(tmpdir(), 'dcsc-shared-'));
  roots.push(root);
  const config = ConfigSchema.parse({ files: { persistSessions: true, sessionFile: join(root, 'sessions.json') } });
  const client = (maxSessions?: number) => {
    const store = new SessionStore(maxSessions);
    loadSessions(store, config);
    store.setPersistenceWriter(createPersistenceWriter(config));
    return store;
  };
  return { client };
}

function server(id: string): CreateSessionInput {
  const raw: RawConfiguration = { id, sliceCtoCode: '7D73CTO1WW', description: id, type: 'server', quantity: 1, tabs: [] };
  return { locale: { country: 'US', geo: 'NA', language: 'en', currency: 'USD' }, solution: { solutionMode: 'General Purpose', masterSlices: ['GP'] },
    mode: 'cto', raw, configurationId: id, reduced: reduceConfiguration(raw, id), primed: true };
}

const setQuantity = (store: SessionStore, handle: string, quantity: number) =>
  store.transact(handle, {}, (_workspace, session) => { session!.raw.quantity = quantity; });
const setName = (store: SessionStore, handle: string, name: string) =>
  store.transact(handle, {}, (_workspace, session) => { session!.raw.name = name; });

describe('clients that share one session folder', () => {
  it('open and continue each other\'s work without a restart, keeping both edits', async () => {
    const { client } = sharedFolder();
    const [a, b] = [client(), client()];
    const { sessions } = await a.createManyAtomic([server('US__one')], { newWorkspaceId: 'ws' });
    const handle = sessions[0]!.id;

    expect(b.get(handle)?.configurationId).toBe('US__one');
    await setQuantity(a, handle, 3);
    await setName(b, handle, 'edited by b');
    expect(a.get(handle)?.raw).toMatchObject({ quantity: 3, name: 'edited by b' });
    expect(b.listWorkspaces().map((workspace) => workspace.revision)).toEqual([3]);

    const added = await b.createManyAtomic([server('US__two')], { workspaceHandle: 'ws' });
    expect(a.get(added.sessions[0]!.id)?.configurationId).toBe('US__two');
  });

  it('refuse to save over a change made while the call ran, even after reloading it', async () => {
    const { client } = sharedFolder();
    const [a, b] = [client(), client()];
    const { sessions } = await a.createManyAtomic([server('US__one')], { newWorkspaceId: 'ws' });
    const handle = sessions[0]!.id;
    const during = (reads: boolean, quantity: number) => a.transact(handle, {}, async (_workspace, session) => {
      session!.raw.name = 'edited by a';
      await setQuantity(b, handle, quantity);
      if (reads) a.get(handle);
    });
    await expect(during(false, 5)).rejects.toThrow(/changed by another client/);
    await expect(during(true, 6)).rejects.toThrow(/changed by another client/);
    expect(a.get(handle)?.raw).toMatchObject({ quantity: 6 });
    expect(a.get(handle)?.raw.name).toBeUndefined();
  });

  it('at capacity, drop the workspace nobody saved recently', async () => {
    const { client } = sharedFolder();
    const a = client(2);
    const oldest = await a.createManyAtomic([server('US__old')], { newWorkspaceId: 'a-old' });
    await a.createManyAtomic([server('US__mid')], { newWorkspaceId: 'b-mid' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const b = client(2);
    await setQuantity(b, oldest.sessions[0]!.id, 2);

    await a.createManyAtomic([server('US__new')], { newWorkspaceId: 'new' });
    expect(client(3).listWorkspaces().map((workspace) => workspace.id).sort()).toEqual(['a-old', 'new']);
  });

  it('find a server added elsewhere after saving something of their own, also in a new client', async () => {
    const { client } = sharedFolder();
    const a = client();
    await a.createManyAtomic([server('US__one')], { newWorkspaceId: 'ws' });
    const b = client();
    const { sessions } = await a.createManyAtomic([server('US__two')], { workspaceHandle: 'ws' });
    await b.createManyAtomic([server('US__other')], { newWorkspaceId: 'other' });
    for (const store of [b, client()]) expect(store.get(sessions[0]!.id)?.configurationId).toBe('US__two');
  });

  it('count the workspaces of every client towards the capacity', async () => {
    const { client } = sharedFolder();
    const clients = [client(2), client(2), client(2)];
    for (const [index, store] of clients.entries()) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      await store.createManyAtomic([server(`US__${index}`)], { newWorkspaceId: `ws${index}` });
    }
    expect(client(9).listWorkspaces().map((workspace) => workspace.id).sort()).toEqual(['ws1', 'ws2']);
  });

  it('never mistake their own save for one made elsewhere', async () => {
    const { client } = sharedFolder();
    const store = client();
    let isDone = false;
    const lookUpUntilDone = async (handle: () => string) => { while (!isDone) { store.get(handle()); await Promise.resolve(); } };
    const creating = store.createManyAtomic([server('US__one')], { newWorkspaceId: 'ws' }).finally(() => { isDone = true; });
    await Promise.all([creating, lookUpUntilDone(() => 'unknown')]);
    const handle = (await creating).sessions[0]!.id;
    isDone = false;
    await Promise.all([setQuantity(store, handle, 2).finally(() => { isDone = true; }), lookUpUntilDone(() => handle)]);
    expect(store.get(handle)).toBe(store.getWorkspace('ws')?.configurations.get(handle));
    expect(client().get(handle)?.raw.quantity).toBe(2);
    expect(store.lastRestoreReport.warnings).toEqual([]);
  });
});
