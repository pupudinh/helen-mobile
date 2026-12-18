/* Vault sync with GitHub, no PC involved. The phone keeps every note with the blob sha it last saw; a pull fetches
   only blobs whose sha changed, a push writes dirty notes one commit each through the contents API.
   Safety: a clash (both sides changed a note) keeps both: the vault's version keeps the name, the phone's version is
   saved beside it as "<name> (phone conflict <stamp>).md" and pushed. Nothing is ever deleted on the remote, and a
   note deleted in the vault disappears from the phone only if the phone had not changed it; every such step is logged. */
import * as vault from './vault.js';

const API = localStorage.getItem('helen-api') || 'https://api.github.com';   // a GitHub Enterprise address, or a local stand-in for tests
const TEXT = /\.(md|base|canvas|json|yaml|yml|txt)$/i;
export const cfg = {
  get repo() { return localStorage.getItem('helen-repo') || ''; }, set repo(v) { localStorage.setItem('helen-repo', v.trim()); },
  get token() { return localStorage.getItem('helen-token') || ''; }, set token(v) { if (v) localStorage.setItem('helen-token', v.trim()); else localStorage.removeItem('helen-token'); },
  get branch() { return localStorage.getItem('helen-branch') || 'main'; },
};
export const state = { busy: false, last: 0, lastResult: '', pending: 0 };
const b64 = (s) => { const u = new TextEncoder().encode(s); let b = ''; for (let i = 0; i < u.length; i += 0x8000) b += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(b); };
const unb64 = (s) => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/\n/g, '')), (c) => c.charCodeAt(0)));
const enc = (p) => p.split('/').map(encodeURIComponent).join('/');

async function gh(path, { method = 'GET', body, raw = false } = {}) {
  const r = await fetch(API + path, { method, headers: { Authorization: `Bearer ${cfg.token}`, Accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  if (!r.ok) { let m = r.statusText; try { m = (await r.json()).message || m; } catch { /* keep */ } const e = new Error(`${r.status} ${m}`); e.status = r.status; throw e; }
  return raw ? r.text() : r.json();
}
export async function test() { const r = await gh(`/repos/${cfg.repo}`); return { ok: true, private: r.private, branch: r.default_branch }; }
const conflictName = (path, side) => path.replace(/(\.[^./]+)?$/, (ext) => ` (${side} conflict ${vault.stamp()})${ext || ''}`);

export async function pull(log) {
  const br = await gh(`/repos/${cfg.repo}/branches/${cfg.branch}`);
  const treeSha = br.commit.commit.tree.sha;
  if (treeSha === (await vault.meta.get('tree'))) return 0;
  const t = await gh(`/repos/${cfg.repo}/git/trees/${treeSha}?recursive=1`);
  if (t.truncated) log('vault is too big for one listing; some notes may be missing');
  const remote = t.tree.filter((e) => e.type === 'blob' && TEXT.test(e.path) && e.size < 1500000);
  const seen = new Set(remote.map((e) => e.path));
  const todo = remote.filter((e) => { const l = vault.notes.get(e.path); return !l || l.sha !== e.sha; });
  let n = 0;
  const work = todo.slice();
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (work.length) {
      const e = work.shift();
      let text; try { text = await gh(`/repos/${cfg.repo}/git/blobs/${e.sha}`, { raw: true }); } catch (err) { log(`could not fetch ${e.path}: ${err.message}`); continue; }
      const l = vault.notes.get(e.path);
      if (l && l.dirty && !l.gone && l.text !== text) {
        const copy = conflictName(e.path, 'phone');
        await vault.put({ path: copy, text: l.text, sha: null, dirty: true });
        log(`clash on ${e.path}: the vault's version kept the name; yours is saved as ${copy}`);
      }
      await vault.put({ path: e.path, text, sha: e.sha, dirty: false });
      n++;
    }
  }));
  for (const l of [...vault.notes.values()]) {
    if (l.sha && !seen.has(l.path)) {
      if (l.dirty && !l.gone) { l.sha = null; await vault.put(l); log(`${l.path} was deleted in the vault but changed here: kept, will be pushed back`); }
      else { await vault.remove(l.path); log(`removed here (deleted in the vault): ${l.path}`); }
    }
  }
  await vault.meta.set('tree', treeSha);
  return n;
}

export async function push(log) {
  let n = 0;
  for (const l of [...vault.notes.values()].filter((x) => x.dirty)) {
    if (l.gone) { await vault.remove(l.path); continue; }   // a renamed memory: the old file is left in the vault, never deleted from here
    const body = { message: `phone: ${l.path}`, content: b64(l.text), branch: cfg.branch, ...(l.sha ? { sha: l.sha } : {}) };
    try {
      const r = await gh(`/repos/${cfg.repo}/contents/${enc(l.path)}`, { method: 'PUT', body });
      if (!/^[0-9a-f]{40}$/.test(r?.content?.sha || '')) throw new Error('no blob sha in the reply');   // stays dirty, tried again next time
      await vault.put({ ...l, sha: r.content.sha, dirty: false }); n++;
    } catch (e) {
      if (e.status === 409 || e.status === 422) {                       // changed in the vault since we last saw it
        let cur; try { cur = await gh(`/repos/${cfg.repo}/contents/${enc(l.path)}?ref=${cfg.branch}`); } catch { cur = null; }
        if (cur && cur.sha !== l.sha) {
          const theirs = unb64(cur.content);
          if (theirs !== l.text) { const copy = conflictName(l.path, 'phone'); await vault.put({ path: copy, text: l.text, sha: null, dirty: true }); log(`clash on ${l.path}: the vault's version kept the name; yours is saved as ${copy}`); }
          await vault.put({ path: l.path, text: theirs, sha: cur.sha, dirty: false });
          continue;
        }
        if (!cur) { await vault.put({ ...l, sha: null }); continue; }  // deleted there: push again as new next time
      }
      log(`push of ${l.path} failed: ${e.message}`);
    }
  }
  if (n) { try { const br = await gh(`/repos/${cfg.repo}/branches/${cfg.branch}`); await vault.meta.set('tree', br.commit.commit.tree.sha); } catch { /* next pull sorts it */ } }
  return n;
}

export async function sync(log = () => {}) {
  if (state.busy) return 'busy';
  if (!cfg.token || !cfg.repo) return 'no token';
  if (!navigator.onLine) return 'offline';
  state.busy = true;
  try {
    const got = await pull(log);
    const sent = await push(log);
    state.last = Date.now(); state.lastResult = `pulled ${got}, pushed ${sent}`;
    await vault.meta.set('lastSync', state.last);
    return state.lastResult;
  } catch (e) { state.lastResult = `failed: ${e.message}`; log(`sync failed: ${e.message}`); return state.lastResult; }
  finally { state.busy = false; state.pending = [...vault.notes.values()].filter((x) => x.dirty).length; }
}
