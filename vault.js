/* The vault on the phone: every note in IndexedDB, searched by keyword (BM25) and by meaning (MiniLM embeddings,
   computed on the phone, kept in IndexedDB), and the memory format PC HELEN uses: one markdown file per fact with
   name / description / type / persistence / surfaces_when / updated in the front matter. */
const DB = 'helen-mobile', VER = 1;
const TEXT = /\.(md|base|canvas|json|yaml|yml|txt)$/i;
const MEM_FOLDERS = { user: 'about-me', school: 'school', project: 'projects', person: 'people', feedback: 'how-to-help', reference: 'reference' };
const STOP = new Set(('the a an and or of to in on for is are was be it this that with as at by from i me my you your he his she her they them we us ' +
  'do does did what when where how why can could should would will about into over under up down not no yes if then than so just also have has had').split(' '));
let db;
export const notes = new Map();          // path -> {path, text, sha, dirty, mtime}
export const vectors = new Map();        // path -> {hash, chunks: [{t, v}]}
const index = { tokens: new Map(), len: new Map(), avg: 1 };

const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
export async function open() {
  db = await new Promise((res, rej) => {
    const r = indexedDB.open(DB, VER);
    r.onupgradeneeded = () => { const d = r.result; for (const s of ['notes', 'vectors']) if (!d.objectStoreNames.contains(s)) d.createObjectStore(s, { keyPath: 'path' });
      if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta'); if (!d.objectStoreNames.contains('chat')) d.createObjectStore('chat', { keyPath: 'id', autoIncrement: true }); };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  for (const n of await req(db.transaction('notes').objectStore('notes').getAll())) notes.set(n.path, n);
  for (const v of await req(db.transaction('vectors').objectStore('vectors').getAll())) vectors.set(v.path, v);
  rebuildIndex();
  try { if (navigator.storage?.persist) await navigator.storage.persist(); } catch { /* best effort */ }
  return notes.size;
}
export const meta = {
  get: (k) => req(db.transaction('meta').objectStore('meta').get(k)),
  set: (k, v) => req(db.transaction('meta', 'readwrite').objectStore('meta').put(v, k)),
};
export async function put(n) { n.mtime = Date.now(); notes.set(n.path, n); await req(db.transaction('notes', 'readwrite').objectStore('notes').put(n)); indexNote(n); }
export async function remove(path) { notes.delete(path); vectors.delete(path); const t = db.transaction(['notes', 'vectors'], 'readwrite'); t.objectStore('notes').delete(path); t.objectStore('vectors').delete(path); await new Promise((r) => { t.oncomplete = r; }); rebuildIndex(); }
export async function putMany(list) { const t = db.transaction('notes', 'readwrite'); const s = t.objectStore('notes'); for (const n of list) { n.mtime = Date.now(); notes.set(n.path, n); s.put(n); } await new Promise((r) => { t.oncomplete = r; }); rebuildIndex(); }
export const chat = {
  all: () => req(db.transaction('chat').objectStore('chat').getAll()),
  add: (m) => req(db.transaction('chat', 'readwrite').objectStore('chat').add(m)),
  clear: () => req(db.transaction('chat', 'readwrite').objectStore('chat').clear()),
};

/* ---- markdown front matter, the same shape memory_core.parse reads ---- */
export function parse(text) {
  const m = /^---\s*\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/.exec(text);
  const meta = {};
  if (!m) return { meta, body: text.trim() };
  for (const line of m[1].split('\n')) { const i = line.indexOf(':'); if (i > 0 && !line.startsWith(' ')) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim().replace(/^"|"$/g, ''); }
  return { meta, body: m[2].trim() };
}
export const title = (path) => path.split('/').pop().replace(/\.[^.]+$/, '');
export const isMemory = (path) => path.startsWith('Memory/') && !path.startsWith('Memory/history/') && path !== 'Memory/MEMORY.md';
export function slug(s) { return s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'note'; }
export const today = () => new Date().toISOString().slice(0, 10);
export const stamp = () => { const d = new Date(); const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}${p(d.getMinutes())}`; };

/** A memory in PC HELEN's format. Replaced text is kept in Memory/history like the PC does. */
export async function remember(text, { type = 'user', persistence = 'standing', description = '', name = '' } = {}) {
  if (/(password|passcode|api[_ ]?key|secret|token)\s*[:=]\s*\S/i.test(text)) throw new Error('That looks like a credential; not storing it.');
  const folder = MEM_FOLDERS[type] || 'about-me';
  name = slug(name || text.split(/\s+/).slice(0, 7).join(' '));
  description = (description || text).replace(/\s+/g, ' ').slice(0, 200);
  const path = `Memory/${folder}/${name}.md`;
  const old = [...notes.keys()].find((p) => isMemory(p) && title(p) === name);
  if (old) {
    const prev = parse(notes.get(old).text);
    if (prev.body === text.trim() && prev.meta.description === description) return { path: old, action: 'unchanged' };
    const h = `Memory/history/${name}.md`; const hist = notes.get(h);
    const entry = `\n## ${today()}: updated from the phone\n*Was:* ${prev.meta.description || ''}\n\n${prev.body}\n`;
    await put({ path: h, sha: hist?.sha || null, dirty: true, text: (hist?.text || `# History of ${name}\nOlder versions, newest last. Nothing here is recalled.\n`) + entry });
    if (old !== path) await put({ path: old, text: '', sha: notes.get(old).sha, dirty: true, gone: true });
  }
  const fm = ['---', `name: ${name}`, `description: ${description}`, `type: ${type}`, `persistence: ${persistence}`, `surfaces_when: `, `updated: ${today()}`, '---'].filter((l) => !l.endsWith(': ')).join('\n');
  await put({ path, text: `${fm}\n${text.trim()}\n`, sha: old === path ? notes.get(old).sha : null, dirty: true });
  return { path, action: old ? 'updated' : 'created' };
}
/** A note in the Inbox, in Pocket's capture format. */
export async function note(text, titleText = '') {
  const t = (titleText || text.split('\n')[0]).replace(/^#+\s*/, '').replace(/[\\/:*?"<>|]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 70) || `Phone note ${stamp()}`;
  let path = `Inbox/${t}.md`, i = 2;
  while (notes.has(path)) path = `Inbox/${t} ${i++}.md`;
  const body = `---\ntype: capture\nsource: HELEN Mobile\ndate: ${today()}\ntags: [inbox, phone]\n---\n# ${t}\n\n${text.trim()}\n`;
  await put({ path, text: body, sha: null, dirty: true });
  return path;
}

/* ---- keyword search: BM25 over tokens, titles counted three times ---- */
export function tokens(s) { return s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((w) => w.length > 1 && !STOP.has(w)); }
function indexNote(n) {
  for (const [, m] of index.tokens) m.delete(n.path);
  if (!n.text || n.gone || !TEXT.test(n.path)) return;
  const { body } = parse(n.text);
  const toks = [...tokens(title(n.path)), ...tokens(title(n.path)), ...tokens(title(n.path)), ...tokens(body.slice(0, 20000))];
  index.len.set(n.path, toks.length || 1);
  for (const t of toks) { let m = index.tokens.get(t); if (!m) index.tokens.set(t, (m = new Map())); m.set(n.path, (m.get(n.path) || 0) + 1); }
}
function rebuildIndex() { index.tokens.clear(); index.len.clear(); for (const n of notes.values()) indexNote(n); }
export function keyword(query, k = 20, filter = () => true) {
  const q = [...new Set(tokens(query))]; if (!q.length) return [];
  let sum = 0; for (const l of index.len.values()) sum += l; index.avg = sum / (index.len.size || 1) || 1;   // notes arrive one at a time: the average is taken fresh
  const N = index.len.size || 1, scores = new Map();
  for (const t of q) {
    const m = index.tokens.get(t); if (!m) continue;
    const idf = Math.log(1 + (N - m.size + .5) / (m.size + .5));
    for (const [p, tf] of m) { if (!filter(p)) continue; const L = index.len.get(p) || 1; const s = idf * (tf * 2.2) / (tf + 1.2 * (1 - .75 + .75 * L / index.avg)); scores.set(p, (scores.get(p) || 0) + s); }
  }
  return [...scores].sort((a, b) => b[1] - a[1]).slice(0, k).map(([path, score]) => ({ path, score }));
}

/* ---- meaning: MiniLM on the phone through transformers.js; vectors kept per note, refreshed when the text changes ---- */
let extractor = null, loadingEmbed = null;
export const embedState = { ready: false, done: 0, total: 0, error: '' };
async function getExtractor() {
  if (extractor) return extractor;
  loadingEmbed ||= (async () => {
    const tf = await import('https://cdn.jsdelivr.net/npm/@huggingface/transformers@3/+esm');
    tf.env.allowLocalModels = false;
    extractor = await tf.pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2', { dtype: 'q8' });
    embedState.ready = true; return extractor;
  })();
  return loadingEmbed;
}
export async function embed(texts) { const ex = await getExtractor(); const out = await ex(texts, { pooling: 'mean', normalize: true }); const list = out.tolist(); out.dispose?.(); return list; }
const hash = (s) => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(36); };
function chunksOf(n) {
  const { meta, body } = parse(n.text);
  if (isMemory(n.path)) return [`${meta.description || ''} ${meta.surfaces_when || ''}\n${body}`.slice(0, 900)];
  const text = `${title(n.path)}\n${body}`; const out = [];
  for (let i = 0; i < text.length && out.length < 6; i += 700) out.push(text.slice(i, i + 800));
  return out.length ? out : [title(n.path)];
}
/** Bring the vectors up to date with the notes, a few notes at a time so the UI stays alive. onProgress(done, total). */
let indexing = null, indexAgain = false;
export function reindex(onProgress = () => {}, opts = {}) {   // one build at a time; a request during a build runs once more after it
  if (indexing) { indexAgain = true; return indexing; }
  indexing = _reindex(onProgress, opts).finally(() => { indexing = null; if (indexAgain) { indexAgain = false; reindex(onProgress, opts); } });
  return indexing;
}
async function _reindex(onProgress = () => {}, { force = false } = {}) {
  const todo = [...notes.values()].filter((n) => n.text && !n.gone && n.path.endsWith('.md') && (force || vectors.get(n.path)?.hash !== hash(n.text)));
  embedState.total = todo.length; embedState.done = 0; embedState.error = '';
  if (!todo.length) { onProgress(0, 0); return 0; }
  try {
    await getExtractor();
    for (let i = 0; i < todo.length; i += 4) {
      const batch = todo.slice(i, i + 4);
      const flat = []; const owners = [];
      for (const n of batch) for (const c of chunksOf(n)) { flat.push(c); owners.push(n.path); }
      const vecs = await embed(flat);
      const t = db.transaction('vectors', 'readwrite'); const s = t.objectStore('vectors');
      for (const n of batch) { const rec = { path: n.path, hash: hash(n.text), chunks: [] }; flat.forEach((c, j) => { if (owners[j] === n.path) rec.chunks.push({ t: c.slice(0, 160), v: vecs[j] }); }); vectors.set(n.path, rec); s.put(rec); }
      await new Promise((r) => { t.oncomplete = r; });
      embedState.done = Math.min(todo.length, i + 4); onProgress(embedState.done, todo.length);
      await new Promise((r) => setTimeout(r, 0));
    }
  } catch (e) { embedState.error = String(e?.message || e); throw e; }
  return todo.length;
}
export async function semantic(query, k = 20, filter = () => true) {
  if (!vectors.size) return [];
  const [q] = await embed([query]);
  const out = [];
  for (const rec of vectors.values()) {
    if (!filter(rec.path) || !notes.has(rec.path)) continue;
    let best = -1, bt = '';
    for (const c of rec.chunks) { let s = 0; for (let i = 0; i < q.length; i++) s += q[i] * c.v[i]; if (s > best) { best = s; bt = c.t; } }
    out.push({ path: rec.path, score: best, snippet: bt });
  }
  return out.sort((a, b) => b.score - a.score).slice(0, k);
}
/** Both kinds together: keyword rank and cosine, each normalised, averaged; memories and notes come back apart. */
export async function recall(query, { memories = 5, notesN = 4 } = {}) {
  const kw = keyword(query, 40), maxKw = kw[0]?.score || 1;
  let sem = []; try { if (embedState.ready || vectors.size) sem = await semantic(query, 40); } catch { /* keyword only */ }
  const scores = new Map();
  for (const r of kw) scores.set(r.path, { kw: r.score / maxKw, cos: 0, snippet: '' });
  for (const r of sem) { const s = scores.get(r.path) || { kw: 0, cos: 0, snippet: '' }; s.cos = Math.max(0, r.score); s.snippet = r.snippet; scores.set(r.path, s); }
  const ranked = [...scores].map(([path, s]) => ({ path, score: sem.length ? (s.kw * .45 + s.cos * .55) : s.kw, snippet: s.snippet })).sort((a, b) => b.score - a.score);
  const mems = ranked.filter((r) => isMemory(r.path) && r.score > (sem.length ? .32 : .15)).slice(0, memories);
  const rest = ranked.filter((r) => !isMemory(r.path) && !r.path.startsWith('Helen/Persona') && r.score > (sem.length ? .3 : .12)).slice(0, notesN);
  return { memories: mems, notes: rest };
}
export function standingInstructions(max = 10) {
  return [...notes.values()].filter((n) => isMemory(n.path) && !n.gone).map((n) => parse(n.text).meta).filter((m) => m.type === 'feedback' && m.description)
    .sort((a, b) => (b.updated || '').localeCompare(a.updated || '')).slice(0, max).map((m) => m.description);
}
export function excerpt(path, chars = 700) { const n = notes.get(path); if (!n) return ''; const { meta, body } = parse(n.text); return (isMemory(path) ? `${meta.description ? meta.description + '\n' : ''}${body}` : body).slice(0, chars); }
