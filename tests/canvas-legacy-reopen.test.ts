import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProjectStore } from '../server/projects/store.ts';
import { decodeDraft, type DraftKey } from '../shared/canvas-drafts.ts';
import { loadCanvasStore } from './helpers/canvas-store.ts';

const node = (id: string, x = 0, y = 0): any => ({ id, type: 'image', position: { x, y }, data: { nodeType: 'image', label: id, status: 'idle' } });

for (const withBase of [true, false]) for (const action of ['lock', 'copy member', 'undo copy']) {
  test(`legacy recovery preserves disk edits after ${action} (base: ${withBase})`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'canvas-replay-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const store = new ProjectStore(root);
    const nodes = [node('m1'), node('m2', 600), node('local', 0, 2000), node('moved', 1000, 2000), node('deleted', 2000, 2000), node('o1', 0, 4000), node('o2', 600, 4000)];
    const { project, canvas } = await store.createProject({ name: 'S', initialNodes: nodes, initialEdges: [{ id: 'e', source: 'm1', target: 'm2' }],
      initialGroups: [{ id: 'g', name: 'G', color: '#112233', nodeIds: ['m1', 'm2'], padding: { left: 80, top: 90, right: 1200, bottom: 60 } }, {id:'other',name:'Other',color:'#663322',nodeIds:['o1','o2']}] });
    const P = project.id, C = canvas.id, K = P + ':' + C;
    const { useAppStore, api, canvasSaves, ApiError } = await loadCanvasStore(t);
    let payload = '';
    Object.assign(window, { __OPENTV_DESKTOP__: { canvasDrafts: async (r: any) => { if (r.payload) payload = r.payload; return {}; } } });
    const read = () => new ProjectStore(root).getCanvas(P, C);
    const write = (d: any, rev?: string) => store.updateCanvas(P, C, { name: d.name, nodes: d.nodes, edges: d.edges, groups: d.groups ?? [], viewport: d.viewport, consistencyLock: d.consistencyLock }, { expectedRevision: rev });
    api.getCanvas = read; api.updateProject = async () => {};
    api.saveCanvas = async (_: string, d: any) => { try { return await write(d, d.revision); } catch (e) { throw new ApiError('conflict', 409); } };
    const s = () => useAppStore.getState();
    const open = (d: any) => useAppStore.setState({ activeProjectId: P, activeCanvasId: C, canvases: { [K]: d }, historyPast: {}, historyFuture: {}, accountStatus: { signedIn: false }, projects: [project], loadSessions: async () => {}, refreshCanvasMediaHealth: async () => {} });
    const flush = async () => assert.ok(await canvasSaves.flushAll());
    const remote = async () => {
      const d = await read();
      d.nodes = [...d.nodes.filter(n => n.id !== 'deleted').map(n => n.id === 'moved' ? { ...n, position: { x: 1500, y: 2000 } } : n), node('added', 4000, 2000)];
      s().handleAppEvent({ type: 'canvas:updated', projectId: P, canvasId: C, payload: { canvas: await write(d) } });
    };
    open(await read());
    const other = await read(); other.nodes.push(node('witness', 3000, 2000)); await write(other);
    s().setNodes(s().getActiveCanvas().nodes.map((n: any) => n.id === 'local' ? { ...n, position: { x: 100, y: 2000 } } : n), true, true);
    await flush();
    let copyId: string | undefined;
    if (action === 'lock') {
      await remote();
      payload = '';
      await s().updateCanvasConsistencyLock({ locked: true, characterIds: ['t'] });
    } else {
      payload = '';
      copyId = s().duplicateNode(action === 'copy member' ? 'm1' : 'local').id;
      if (action === 'undo copy') {
        await flush();
        payload = '';
        s().undo();
      }
    }
    await flush();

    // Recreate the interrupted save and remove metadata unavailable to older clients.
    assert.ok(payload);
    const raw = JSON.parse(payload);
    for (const entry of [...raw.past, ...raw.future]) delete entry.recoveryBase;
    const back = await write(raw.base);
    assert.equal(back.revision, raw.canvas.revision);
    if (!withBase) delete raw.base;
    open(await read());
    const key: DraftKey = ['local', project.rootDir, P, C, 'writer'];
    const draft = decodeDraft(key, JSON.stringify(raw));
    assert.ok(draft);
    assert.ok(s().restoreCanvasDraft(key, draft, s().getActiveCanvas(), () => true));
    await flush();
    if (action !== 'lock') await remote();

    const redoFirst = action === 'undo copy';
    for (const redo of [redoFirst, !redoFirst, redoFirst]) {
      if (redo) s().redo();
      else s().undo();
      await flush();
      const disk = await read();
      assert.ok((await s().openCanvas(P, C)).ok);
      const seen = (id: string) => disk.nodes.find(n => n.id === id);
      assert.deepEqual(s().getActiveCanvas().nodes.map((n: any) => n.id), disk.nodes.map(n => n.id));
      assert.ok(seen('added'));
      assert.equal(seen('deleted'), undefined);
      assert.equal(seen('moved')?.position.x, 1500);
      if (copyId) assert.equal(Boolean(seen(copyId)), redo);
    }
  });
}
