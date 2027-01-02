import { desktopCanvasDrafts } from '../host';
import {
  decodeDraft, historyDepth, maxDraftBytes as maxBytes, draftRetention as retention, maxDrafts, validGraph, type CanvasDraft, type DraftKey,
} from '../../../shared/canvas-drafts.ts';
export { draftScope, draftMatches, decodeDraft, type CanvasDraft, type DraftKey } from '../../../shared/canvas-drafts.ts';
import { localPreferences, type Preferences } from './preferences';
import { normalizeGroups } from '../../../shared/canvas-groups.ts';
import { historyState, reconcileWithConflicts } from './reconcileCanvas';
import { recoveryFields } from './canvasHistory';
import { sameJson } from './sameJson';
import type { CanvasDocument } from '@shared/types';
import type { CanvasHistorySnapshot } from './useAppStore';

// A PUT can commit before its ACK reaches the renderer. Only the server's
// write metadata may differ. In particular, revision alone omits viewport.
export function draftAlreadySaved(draft: CanvasDocument, saved: CanvasDocument) {
  return sameJson({ ...draft, revision: saved.revision, updatedAt: saved.updatedAt }, saved);
}

const snapshots = new WeakMap<CanvasHistorySnapshot, string>();

// History snapshots are immutable. Avoid serializing the same large graph
// on every keystroke. Prefer the current document over its base and history.
export function encodeDraft(canvas: CanvasDocument, past: CanvasHistorySnapshot[], future: CanvasHistorySnapshot[], base?: CanvasDocument) {
  const doc = JSON.stringify(canvas);
  let remaining = maxBytes - new Blob([doc]).size - 64;
  if (remaining < 0) return;
  function fits(json: string) {
    const size = new Blob([json]).size + 1;
    if (size > remaining) return false;
    remaining -= size;
    return true;
  }
  const original = base && base !== canvas ? JSON.stringify(base) : undefined;
  const before = original && fits(original) ? ',"base":' + original : '';
  function recent(items: CanvasHistorySnapshot[]) {
    const values: string[] = [];
    for (const item of items) {
      // A missing field in older drafts inherits saved groups during recovery.
      const json = snapshots.get(item) ?? JSON.stringify({ ...item, groups: item.groups ?? [] });
      if (!fits(json)) break;
      snapshots.set(item, json);
      values.push(json);
    }
    return values;
  }
  const undo = recent(past.slice(-historyDepth).reverse()).reverse();
  const redo = recent(future.slice(0, historyDepth));
  return '{"canvas":' + doc + before + ',"past":[' + undo.join(',') + '],"future":[' + redo.join(',') + ']}';
}

export function recoveryHistory(current: CanvasDocument, recoveryBase: CanvasDocument) {
  return [{
    recoveryBase, nodes: current.nodes, edges: current.edges,
    ...(current.groups && { groups: current.groups }), fields: recoveryFields(current),
  }];
}

export function recoverDraft(raw: CanvasDraft, current: CanvasDocument) {
  const base = raw.base && repairGroups(raw.base);
  const unknown = !raw.canvas.revision && !current.revision;
  // Compare repaired groups. A malformed group alone cannot prove divergence.
  const reference = base ?? (unknown ? repairGroups(raw.canvas, current.groups) : raw.canvas);
  const diverged = unknown && (!sameGraph(current, reference) || !sameMetadata(current, reference));
  // A pending Redo is not evidence about the copy commands on the Undo stack.
  const copies = diverged && !base ? savedMemberCopies(raw.past, current, reference) : undefined;
  const redoCount = copies ? additionPrefix(copies.written, raw.future) :
    diverged && !base ? ordinaryAdditions(raw, current, reference) : undefined;
  // A discarded Redo cannot invalidate an independently verified addition chain.
  const future = redoCount === undefined ? raw.future : raw.future.slice(0, redoCount);
  // A corrupt comparison is no more informative than a missing one.
  // A legacy recovery marker on either stack can affect the other.
  const past = copies?.past ?? raw.past;
  const legacy = [...past, ...future].some((item: CanvasHistorySnapshot) =>
    ((item.fields !== undefined && !recordedSplit(item)) || item.recoveryBase !== undefined) && !validComparison(item));
  const sameRevision = raw.canvas.revision === current.revision && (!diverged || redoCount !== undefined);
  // On conflict, replay no deletion for a damaged group. Its latest members
  // may exist only in the remote document, outside the draft's node set.
  const fallback = base && !sameRevision ? base.groups : current.groups;
  let canvas = copies?.canvas ?? repairGroups(raw.canvas, fallback);
  // Capture the same viewport in the recovered document and its Undo comparison.
  // A pan does not change the revision.
  const before = base?.viewport;
  const local = canvas.viewport;
  if (sameRevision && base && before?.x === local?.x && before?.y === local?.y && before?.zoom === local?.zoom) {
    canvas = { ...canvas, viewport: current.viewport };
  }
  function repairHistory(items: CanvasHistorySnapshot[], undo: boolean) {
    if (!items.every(validGroupEdit)) return [];
    const repaired: CanvasHistorySnapshot[] = [];
    for (const entry of undo ? [...items].reverse() : items) {
      if (entry.gridSplit !== undefined && !recordedSplit(entry)) break;
      const item = repairGroups(entry, current.groups);
      if (item.fields !== undefined && (typeof item.fields?.name !== 'string' || item.groupEdit)) break;
      const recorded = item.recoveryBase;
      if (recorded !== undefined) {
        if (!validComparison(item)) break;
        // Inheriting later groups here would make Undo treat them as deletions.
        repaired.push({ ...item, recoveryBase: repairGroups(recorded) });
      } else if (legacy && (!item.groupEdit || item.groupEdit.copy) && !item.gridSplit) {
        // Two neighbouring snapshots can include an intervening remote save.
        // Only the pending write has a saved endpoint to compare against.
        if (repaired.length || !sameRevision || !sameGraph(current, entry)) break;
        if (item.fields && !sameMetadata(current, item.fields)) break;
        if (!item.fields && !item.groupEdit && sameGraph(current, canvas)) break;
        if (item.groupEdit && !sameGraph(canvas, raw.canvas)) break;
        const comparison = item.groupEdit ? memberComparison(item, canvas, undo) :
          { ...historyState(canvas), fields: item.fields && recoveryFields(canvas) };
        if (!comparison) break;
        // The revision does not include viewport changes from another editor.
        const target = item.fields
          ? { ...item, fields: { ...recoveryFields(current), viewport: canvas.viewport } }
          : item;
        repaired.push({ ...target, recoveryBase: comparison });
      } else repaired.push(item);
    }
    return undo ? repaired.reverse() : repaired;
  }
  const draft = {
    ...raw,
    canvas,
    base,
    past: repairHistory(past, true),
    future: repairHistory(future, false),
  };
  if (redoCount !== undefined) {
    // Each proven addition starts at its own predecessor, even after a later
    // ambiguous entry was dropped. Replaying a full snapshot loses newer edits.
    draft.future = draft.future.map((entry, i, stack) => ({
      ...entry, recoveryBase: historyState(i ? stack[i - 1] : copies?.written ?? canvas),
    }));
  }
  if (sameRevision) return draft;
  // A background job may have added outputs since the crash. Avoid replaying
  // old undo entries across revisions. Undo only the changes made by recovery.
  const result = draft.base ? reconcileWithConflicts(draft.canvas, current, draft.base) :
    { canvas: { ...draft.canvas, revision: current.revision } };
  // Without a base, a viewport difference cannot be attributed to this editor.
  const target = base ? current : { ...current, viewport: result.canvas.viewport };
  return { ...result, past: recoveryHistory(target, result.canvas), future: [] };
}

// Any boundary between commands can be the last save. Walk back only as far
// as the recorded edits prove, keeping the verified suffix at an unrelated edit.
function savedMemberCopies(
  past: CanvasHistorySnapshot[],
  saved: CanvasDocument, canvas: CanvasDocument,
) {
  const last = past.at(-1);
  if (!last?.groupEdit?.copy || !sameMetadata(saved, canvas) || !validGroupEdit(last)) return;
  // Draft encoding drops nested undefined properties from newly copied nodes.
  const persisted: CanvasDocument = { ...saved, nodes: JSON.parse(JSON.stringify(saved.nodes)) };
  const withoutPadding = (doc: CanvasDocument) => doc.groups?.map(({ padding, ...group }) => group);
  const written = { ...canvas, groups: last.groupEdit.groups };
  if (!sameJson(withoutPadding(written), withoutPadding(canvas))) return;
  let endpoint: CanvasDocument = written;
  const candidates: CanvasDocument[] = [written];
  for (const step of [...past].reverse()) {
    const edit = step.groupEdit;
    if (!edit || step.fields || step.recoveryBase || step.gridSplit || !validGroupEdit(step)) break;
    if (!Array.isArray(step.groups) || step.groups.some(g => !g || !Array.isArray(g.nodeIds))) break;
    if (edit.copy) {
      if (!memberComparison(step, endpoint, true)) break;
    } else {
      // Renames, colors and frame resizes leave the graph and membership intact.
      if (edit.moved.length || !sameGraph({ ...step, groups: edit.groups }, endpoint)) break;
      const membership = (groups: typeof edit.groups) => groups.map(({ id, nodeIds }) => ({ id, nodeIds }));
      if (!sameJson(membership(step.groups), membership(edit.groups))) break;
    }
    endpoint = { ...endpoint, nodes: step.nodes, edges: step.edges, groups: step.groups };
    candidates.push(endpoint);
  }
  const verified = candidates.length - 1;
  if (!verified) return;
  for (const candidate of candidates) {
    if (!sameJson(withoutPadding(saved), withoutPadding(candidate)) ||
        !sameGraph(persisted, { ...candidate, groups: saved.groups })) continue;
    return { canvas: reconcileWithConflicts(canvas, persisted, candidate).canvas, written, past: past.slice(-verified) };
  }
}

function additionPrefix(start: CanvasHistorySnapshot, steps: CanvasHistorySnapshot[]) {
  let previous: CanvasHistorySnapshot = start;
  const seen = new Set(start.nodes.map(n => n.id));
  let count = 0;
  for (const step of steps) {
    if (!ordinarySnapshot(step) || step.nodes.length <= previous.nodes.length ||
        !sameGraph(previous, { ...step, nodes: step.nodes.slice(0, previous.nodes.length) })) break;
    for (const n of step.nodes.slice(previous.nodes.length)) {
      if (seen.has(n.id)) return count;
      seen.add(n.id);
    }
    previous = step;
    count++;
  }
  return count;
}

function ordinarySnapshot(step: CanvasHistorySnapshot) {
  return step.fields === undefined && step.recoveryBase === undefined &&
    step.groupEdit === undefined && step.gridSplit === undefined;
}

// No proven Undo chain returns undefined. Otherwise keep only the initial
// Redo entries that extend it. A later ambiguous edit cannot invalidate Undo.
function ordinaryAdditions(raw: CanvasDraft, saved: CanvasDocument, canvas: CanvasDocument) {
  if (!raw.past.length || !sameMetadata(saved, canvas) || !sameGraph(saved, raw.past[0])) return undefined;
  if (!ordinarySnapshot(raw.past[0]) || new Set(saved.nodes.map(n => n.id)).size !== saved.nodes.length) return;
  const undo = [...raw.past.slice(1), canvas];
  const count = additionPrefix(saved, [...undo, ...raw.future]);
  return count < undo.length ? undefined : count - undo.length;
}

function sameGraph(saved: CanvasHistorySnapshot, entry: CanvasHistorySnapshot) {
  return sameJson(saved.nodes, entry.nodes) && sameJson(saved.edges, entry.edges) &&
    sameJson(saved.groups ?? [], entry.groups ?? []);
}

function sameMetadata(saved: CanvasDocument, fields: Pick<CanvasDocument, 'name' | 'consistencyLock'>) {
  return saved.name === fields.name && sameJson(saved.consistencyLock, fields.consistencyLock);
}

function validComparison({ recoveryBase: base, fields, groupEdit }: CanvasHistorySnapshot) {
  if (!base || !validGraph(base) || (groupEdit?.copy && 'name' in base)) return false;
  if (fields === undefined) return true;
  return !groupEdit && typeof fields?.name === 'string' &&
    typeof ('name' in base ? base.name : base.fields?.name) === 'string';
}

function recordedSplit({ gridSplit }: CanvasHistorySnapshot) {
  return gridSplit && (gridSplit.action === 'restore' || gridSplit.action === 'remove') &&
    Array.isArray(gridSplit.ids) && gridSplit.ids.length > 0 && gridSplit.ids.every(id => typeof id === 'string');
}

// Accept one recorded membership change at the saved endpoint. A later
// deletion can mimic the same change, so never infer it from a newer graph.
function memberComparison(entry: CanvasHistorySnapshot, canvas: CanvasDocument, undo: boolean) {
  const before = undo ? entry : canvas;
  const after = undo ? canvas : entry;
  if (after.nodes.length !== before.nodes.length + 1) return;
  const ids = new Set(before.nodes.map(n => n.id));
  const added = after.nodes.filter(n => !ids.has(n.id));
  if (added.length !== 1 || ids.size !== before.nodes.length ||
      new Set(after.nodes.map(n => n.id)).size !== after.nodes.length) return;
  const written = entry.groupEdit!.groups;
  const prior = undo ? entry.groups : written;
  const next = undo ? written : entry.groups;
  if (!prior || !next || prior.length !== next.length) return;
  let changes = 0;
  for (const [i, group] of next.entries()) {
    const rest = group.nodeIds.filter(id => id !== added[0].id);
    if (prior[i].id !== group.id || !sameJson(rest, prior[i].nodeIds)) return;
    changes += group.nodeIds.length - rest.length;
  }
  if (changes !== 1) return;
  if (!sameJson(after.nodes.filter(n => ids.has(n.id)), before.nodes) ||
      !sameJson(entry.edges, canvas.edges) || !sameJson(written, canvas.groups ?? [])) return;
  return historyState(canvas);
}

// Only an explicit empty array means "ungroup all". Wait for the disk snapshot
// before repairing damage so valid local groups and unrelated saved groups survive.
function repairGroups<T extends CanvasHistorySnapshot>(graph: T, saved?: CanvasDocument['groups']): T {
  if (graph.groups === undefined && !saved?.length) return graph;
  const groups = normalizeGroups(graph.groups, graph.nodes);
  const intact = Array.isArray(graph.groups) && graph.groups.length === groups.length;
  return { ...graph, groups: intact || !saved?.length ? groups : normalizeGroups([...groups, ...saved], graph.nodes) };
}

function validGroupEdit({ groupEdit, nodes }: CanvasHistorySnapshot) {
  if (groupEdit === undefined) return true;
  return Array.isArray(groupEdit?.groups) && normalizeGroups(groupEdit.groups, nodes).length === groupEdit.groups.length &&
    Array.isArray(groupEdit.moved) && groupEdit.moved.every(n => typeof n?.id === 'string' &&
      Number.isFinite(n.position?.x) && Number.isFinite(n.position?.y));
}

let connection: Promise<IDBDatabase> | undefined;

async function database() {
  return connection ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('opentv-canvas-drafts', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('drafts').createIndex('savedAt', 'savedAt');
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => { connection = undefined; db.close(); };
      db.onclose = () => { connection = undefined; };
      resolve(db);
    };
  }).catch(error => {
    connection = undefined;
    throw error;
  });
}

// Read only index keys during pruning, never load unrelated canvas content.
// Bound each active writer separately. Only the recovery scan, with Web
// Locks ownership information, may evict abandoned slots across writers.
function prune(store: IDBObjectStore, eligible: (key: DraftKey) => boolean, keep?: DraftKey[]) {
  const cursor = store.index('savedAt').openKeyCursor(null, 'prev');
  let count = 0;
  cursor.onsuccess = () => {
    const item = cursor.result;
    if (!item) return;
    const key = item.primaryKey as DraftKey;
    if (Number(item.key) < Date.now() - retention) store.delete(key);
    else if (eligible(key)) {
      if (++count > maxDrafts) store.delete(key);
      else keep?.push(key);
    }
    item.continue();
  };
}

async function transaction(run: (store: IDBObjectStore) => void) {
  const db = await database();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('drafts', 'readwrite', { durability: 'strict' });
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
    run(tx.objectStore('drafts'));
  });
}

export async function removeDraft(key: DraftKey) {
  const native = desktopCanvasDrafts();
  if (native) {
    if (!await native({ action: 'remove', key })) throw new Error('Draft deletion not confirmed');
    return;
  }
  return transaction(store => store.delete(key));
}

// Legacy IndexedDB markers contain only opaque write IDs. Native drafts
// are always retired through the profile database, independent of origin.
const discardedKey = 'discardedCanvasDrafts';
interface PendingDraft {
  key: DraftKey;
  writeId: string;
  latest?: CanvasDraft;
  writing: boolean;
  retry?: ReturnType<typeof setTimeout>;
}
const writes = new Map<string, PendingDraft>();
export function noteDiscard(id: string, preferences: Preferences = localPreferences()) {
  const ids = (preferences.get(discardedKey) ?? '').split(',').filter(Boolean);
  preferences.set(discardedKey, [...ids, id].slice(-maxDrafts).join(','));
}

export function isDiscarded(id?: string, preferences: Preferences = localPreferences()) {
  return !!id && preferences.get(discardedKey)?.split(',').includes(id);
}

export async function readDraft(key: DraftKey) {
  const native = desktopCanvasDrafts();
  if (native) {
    const record = await native({ action: 'read', key });
    return record.payload ? decodeDraft(key, record.payload) : undefined;
  }
  const db = await database();
  const record = await new Promise<{ payload: string; savedAt: number; writeId?: string } | undefined>((resolve, reject) => {
    const request = db.transaction('drafts').objectStore('drafts').get(key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  if (record && isDiscarded(record.writeId)) {
    await removeDraft(key);
    return;
  }
  if (record && record.savedAt >= Date.now() - retention) return decodeDraft(key, record.payload);
}

const lockPrefix = 'opentv-canvas:';
let writer: string | undefined;
let ownership: Promise<void> | undefined;

export function draftWriter() {
  return writer ??= crypto.randomUUID();
}

function ownWriter() {
  return ownership ??= new Promise<void>((resolve, reject) => {
    void navigator.locks.request(lockPrefix + draftWriter(), () => {
      resolve();
      return new Promise<void>(() => {});
    }).catch(reject);
  });
}

export async function availableDrafts(scope: string, locks: LockManager | null = navigator.locks) {
  const native = desktopCanvasDrafts();
  if (native) {
    const { keys } = await native({ action: 'list', scope });
    return (keys ?? []).filter(key => key[4] !== writer);
  }
  if (!locks?.query) return [];
  const keys: DraftKey[] = [];
  // A writer acquires its lock before publishing. Inspect only writers
  // already present when we query locks, never a newly opened tab.
  const db = await database();
  const candidates = await new Promise<Set<string>>((resolve, reject) => {
    const request = db.transaction('drafts').objectStore('drafts').getAllKeys();
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(new Set((request.result as DraftKey[]).map(key => key[4])));
  });
  const live = new Set((await locks.query()).held?.map(lock => lock.name));
  await transaction(store => prune(store, key => key[0] === scope && candidates.has(key[4]) &&
    key[4] !== writer && !live.has(lockPrefix + key[4]), keys));
  return keys;
}

// Serialize recovery with other tabs' restore and discard decisions. Keep the
// orphan intact on a stale navigation. Transfer it to the new writer in the
// same transaction so a crash before the next capture cannot lose the edit.
export function discardOrphan(key: DraftKey) {
  if (desktopCanvasDrafts()) return removeDraft(key);
  return navigator.locks.request(lockPrefix + key[4], { ifAvailable: true }, async lock => {
    if (!lock) throw new Error('Draft is in use');
    await removeDraft(key);
  });
}

export async function claimDraft(key: DraftKey, apply: (draft: CanvasDraft) => boolean) {
  const native = desktopCanvasDrafts();
  if (native) {
    const draft = await readDraft(key);
    if (!draft) return true;
    if (!apply(draft)) return false;
    // Dispatch before the newly enqueued edit drains on the next microtask.
    await native({ action: 'claim', key, writer: draftWriter() });
    return true;
  }
  await ownWriter();
  return navigator.locks.request(lockPrefix + key[4], { ifAvailable: true }, lock =>
    lock ? transferDraft(key, apply) : false);
}

async function transferDraft(key: DraftKey, apply: (draft: CanvasDraft) => boolean) {
  let consumed = false;
  await transaction(store => {
    const request = store.get(key);
    request.onsuccess = () => {
      const record = request.result;
      const draft = record && !isDiscarded(record.writeId) && record.savedAt >= Date.now() - retention && decodeDraft(key, record.payload);
      if (!draft) {
        consumed = true;
        return;
      }
      if (!apply(draft) || !writer) return;
      store.put(record, [key[0], key[1], key[2], key[3], writer]);
      store.delete(key);
      consumed = true;
    };
  });
  return consumed;
}

// A writer owns its slot for the renderer lifetime. IDB serializes readwrite
// transactions on the same store, including an ACK racing an earlier put.
export function captureDraft(
  key: DraftKey, draft: CanvasDraft, warn: () => void,
) {
  if (!desktopCanvasDrafts() && !navigator.locks?.query) {
    warn();
    return;
  }
  // Enqueue allocates fresh key arrays. Keep one marker until the whole
  // pending cycle retires, including a previous durable but superseded write.
  const slot = JSON.stringify(key);
  const pending: PendingDraft = writes.get(slot) ?? { key, writeId: crypto.randomUUID(), writing: false };
  writes.set(slot, pending);
  clearTimeout(pending.retry);
  pending.latest = draft;
  if (!pending.writing) void drainDraft(key, pending, warn);
  return (departing?: boolean) => {
    if (writes.get(slot) !== pending) return;
    // Login can change during one save cycle. The latest ACK covers every
    // slot this renderer wrote for the same physical canvas.
    const removals: Promise<void>[] = [];
    for (const [id, entry] of writes) {
      if (entry.key[1] !== key[1] || entry.key[2] !== key[2] || entry.key[3] !== key[3] || entry.key[4] !== key[4]) continue;
      writes.delete(id);
      clearTimeout(entry.retry);
      entry.latest = undefined;
      if (desktopCanvasDrafts()) removals.push(removeDraft(entry.key));
      else {
        if (departing) {
          try { noteDiscard(entry.writeId); } catch { warn(); }
        }
        void ownWriter().then(() => removeDraft(entry.key)).catch(warn);
      }
    }
    return Promise.all(removals).then(() => true, () => { warn(); return false; });
  };
}

// Hold at most the in-flight payload and the latest immutable edit per slot.
// Start each transaction before accepting the next payload for serialization.
async function drainDraft(key: DraftKey, pending: PendingDraft, warn: () => void) {
  pending.writing = true;
  try {
    const native = desktopCanvasDrafts();
    await (native ? undefined : ownWriter());
    while (pending.latest) {
      const draft = pending.latest;
      pending.latest = undefined;
      try {
        const payload = encodeDraft(draft.canvas, draft.past, draft.future, draft.base);
        if (!payload) {
          warn();
          continue;
        }
        if (native) {
          try {
            if (!await native({ action: 'put', key, payload, writeId: pending.writeId })) {
              throw new Error('Draft write not confirmed');
            }
          } catch {
            // Keep one retry per slot. Never recreate a retired draft or
            // overwrite a more recent edit while the IPC was outstanding.
            if (writes.get(JSON.stringify(key)) !== pending) return;
            warn();
            if (pending.latest) continue;
            pending.latest = draft;
            pending.retry = setTimeout(() => void drainDraft(key, pending, warn), 1000);
            return;
          }
          continue;
        }
        await transaction(store => {
          store.put({ savedAt: Date.now(), payload, writeId: pending.writeId }, key);
          prune(store, slot => slot[4] === key[4]);
        });
      } catch {
        warn();
      }
    }
  } catch {
    warn();
  } finally {
    pending.writing = false;
  }
}
