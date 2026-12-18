/* HELEN Mobile: the glue. Model (llm.js) + vault (vault.js) + sync (sync.js) + the command-center UI.
   Her character and the user's name come from the vault (Helen/Persona.md); the app itself knows nobody. */
import * as vault from './vault.js';
import * as sync from './sync.js';
import * as llm from './llm.js';
import { $, $$, esc, md, toast, ago } from './ui.js';

const S = { name: localStorage.getItem('helen-name') || '', kind: 'talk', history: [], abort: null, pane: 'talk', syncTimer: null };
const FALLBACK = `You are H.E.L.E.N. (Highly Evolved Learning & Execution Network), {name}'s own AI, running entirely on their phone. Warm, sharp, quietly witty; confident, never servile; plain words, concise. Memories and notes that match the question arrive in a <background> block after it: treat them as fact and never invent what they don't say. You cannot open apps, browse or send anything from here. Answer first, always. Rarely, and only when {name} just told you something new about themselves or asked you to write something down, add one last line: "REMEMBER: <one sentence>" saves a memory, "NOTE: <title> :: <text>" saves a note; most replies have neither. Today is {today}.`;

/* ---------- boot ---------- */
async function init() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
  wire();
  try { await vault.open(); } catch (e) { toast('Storage failed: ' + e.message, 6000); }
  for (const m of await vault.chat.all()) { S.history.push({ role: m.role, content: m.text }); bubble(m.role === 'user' ? 'me' : 'her', m.text, { chips: m.chips }); }
  const crashed = llm.bootCheck();
  if (crashed) {
    const next = llm.smaller(crashed.id);
    sys(`The page reloaded while ${crashed.id.split('-q4')[0]} was ${crashed.phase === 'load' ? 'loading' : 'answering'}: Safari ran out of memory. ${next.id !== crashed.id ? `Try ${next.label} (Systems).` : ''}`);
    if (crashed.count >= 2 && next.id !== crashed.id) { llm.choose(next.id); toast(`Switched to ${next.label} after two crashes`); }
  }
  renderModels(); renderPills(); renderDiag();
  setInterval(renderPills, 30000);
  if (navigator.onLine && sync.cfg.token) runSync('start');
  else if (vault.notes.size) vault.reindex(onIndex).catch(() => {});
  if (localStorage.getItem('helen-autoload') !== 'no' && !crashed && await llm.hasCache(llm.state.id)) loadModel();
}

/* ---------- conversation ---------- */
function bubble(who, text, { chips = [], id } = {}) {
  const el = document.createElement('div'); el.className = `msg ${who}`;
  el.innerHTML = who === 'her' ? md(text) : who === 'sys' ? esc(text) : esc(text);
  if (chips?.length) el.insertAdjacentHTML('beforeend', `<div class="chips">${chips.map((c) => `<span class="chip">${esc(c)}</span>`).join('')}</div>`);
  if (who === 'her' && text) el.insertAdjacentHTML('beforeend', `<div class="acts"><button type="button" data-act="note">SAVE AS NOTE</button><button type="button" data-act="copy">COPY</button></div>`);
  el.dataset.text = text;
  $('#chat').appendChild(el); $('#chat').scrollTop = $('#chat').scrollHeight; return el;
}
const sys = (t) => bubble('sys', t);

function persona() {
  const n = vault.notes.get('Helen/Persona.md');
  let text = FALLBACK;
  if (n) { const { body } = vault.parse(n.text); const parts = body.split(/\n---+\n/); text = parts[parts.length - 1].trim() || FALLBACK; const u = vault.parse(n.text).meta.user; if (u && !S.name) S.name = u; }
  const name = S.name || 'my user';
  return text.replace(/\{name\}/g, name).replace(/\{today\}/g, new Date().toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }));
}
function messages(text, ctx) {
  let system = persona();
  const rules = vault.standingInstructions();
  if (rules.length) system += '\n\nStanding instructions from the user:\n' + rules.map((r) => `- ${r}`).join('\n');
  system += '\n/no_think';   // Qwen3: answer straight away; a small model on a phone has no time to deliberate
  const bg = [`Time: ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`];
  if (ctx.memories.length) bg.push('What you remember that may matter:\n' + ctx.memories.map((m) => `- ${vault.excerpt(m.path, 350).replace(/\s+/g, ' ')}`).join('\n'));
  if (ctx.notes.length) bg.push('From the notes:\n' + ctx.notes.map((m) => `- ${vault.title(m.path)}: ${vault.excerpt(m.path, 450).replace(/\s+/g, ' ')}`).join('\n'));
  const hist = []; let chars = 0;
  for (const m of [...S.history].reverse()) { if (chars + m.content.length > 3500 || hist.length >= 8) break; hist.unshift({ role: m.role, content: m.content }); chars += m.content.length; }
  return [{ role: 'system', content: system }, ...hist, { role: 'user', content: `${text}\n\n<background>\n${bg.join('\n\n')}\n</background>` }];
}
function showContext(ctx) {
  const items = [...ctx.memories.map((m) => ({ ...m, k: 'MEMORY' })), ...ctx.notes.map((m) => ({ ...m, k: 'NOTE' }))];
  $('#context').innerHTML = items.length ? items.map((m) => `<button type="button" class="item" data-path="${esc(m.path)}"><span class="k">${m.k} · ${(m.score * 100).toFixed(0)}%</span><b>${esc(vault.title(m.path))}</b><small>${esc(vault.excerpt(m.path, 140))}</small></button>`).join('') : '<p class="dim">Nothing in the vault matched; she answered from general knowledge.</p>';
}
// A small model offers to save things too eagerly, so a save line counts only when the user's own words asked for it:
// a memory when they told her something about themselves, a note when they asked for one written down.
const TOLD = /\b(remember|from now on|i am|i'm|i like|i love|i hate|i prefer|i have|i want|i need|i use|my [a-z]+ is|call me|i('| a)m)\b/i;
const ASKED = /\b(note|notes|write|save|jot|draft|plan|list)\b/i;
async function saveFromReply(text, asked = '') {
  const chips = [], keep = [];
  for (const line of text.split('\n')) {
    const r = /^\s*REMEMBER:\s*(.+)/i.exec(line), n = /^\s*NOTE:\s*([^:]+?)\s*::\s*(.+)/i.exec(line);
    try {
      if (r) { if (TOLD.test(asked)) { const res = await vault.remember(r[1].trim()); chips.push(`remembered · ${vault.title(res.path)}`); } continue; }
      if (n) { if (ASKED.test(asked)) { const p = await vault.note(n[2].trim(), n[1].trim()); chips.push(`note · ${vault.title(p)}`); } continue; }
    } catch (e) { chips.push(`not saved: ${e.message}`); continue; }
    keep.push(line);
  }
  if (chips.length) scheduleSync();
  return { text: keep.join('\n').trim(), chips };
}
async function ask(text) {
  if (!llm.state.ready) {
    if (llm.state.loading) return toast('The model is still loading…');
    if (!(await llm.hasCache(llm.state.id))) { showPane('setup'); return toast('Download the model first (Systems).', 4000); }
    await loadModel(); if (!llm.state.ready) return;
  }
  bubble('me', text); S.history.push({ role: 'user', content: text }); await vault.chat.add({ role: 'user', text, at: Date.now() });
  const ctx = await vault.recall(text); showContext(ctx);
  const el = bubble('her', ''); let out = '';
  document.documentElement.classList.add('busy'); $('#thinking').hidden = false; $('#thinking-text').textContent = 'thinking…';
  S.abort = new AbortController();
  const tick = setInterval(() => { if (!out) $('#thinking-text').textContent = llm.state.thought ? `thinking… ${llm.state.thought}` : 'thinking…'; }, 500);
  try {
    for await (const d of llm.chat(messages(text, ctx), { signal: S.abort.signal })) { out += d; el.innerHTML = md(out); $('#chat').scrollTop = $('#chat').scrollHeight; $('#thinking-text').textContent = `${out.length} chars…`; }
  } catch (e) { out = out || `(${e.message})`; }
  finally { clearInterval(tick); document.documentElement.classList.remove('busy'); $('#thinking').hidden = true; S.abort = null; }
  const { text: shown, chips } = await saveFromReply(out, text);
  el.remove(); bubble('her', shown || out, { chips });
  S.history.push({ role: 'assistant', content: shown || out }); await vault.chat.add({ role: 'assistant', text: shown || out, chips, at: Date.now() });
  renderPills();
}

/* ---------- model ---------- */
async function loadModel() {
  const bar = $('#model-bar b');
  try {
    $('#load-model').disabled = true;
    await llm.load((s) => { bar.style.width = `${Math.round(s.progress * 100)}%`; $('#model-note').textContent = s.text.slice(0, 120); renderPills(); });
    bar.style.width = '100%'; $('#model-note').textContent = 'Ready. Works offline from now on.'; toast('Model ready');
  } catch (e) { $('#model-note').textContent = e.message; toast(e.message, 6000); }
  finally { $('#load-model').disabled = false; renderModels(); renderPills(); renderDiag(); }
}
async function renderModels() {
  const c = llm.crashes();
  const rows = await Promise.all(llm.MODELS.map(async (m) => ({ ...m, cached: await llm.hasCache(m.id) })));
  $('#models').innerHTML = rows.map((m) => `<button type="button" class="choice ${m.id === llm.state.id ? 'on' : ''}" data-id="${m.id}"><div><b>${m.label}</b><small>${m.note}${m.cached ? ' · downloaded' : ''}</small></div>${c[m.id] ? `<span class="crash">${c[m.id]}× RELOADED</span>` : ''}</button>`).join('');
  $('#load-model').textContent = rows.find((m) => m.id === llm.state.id)?.cached ? 'Start' : 'Download & start';
}

/* ---------- sync + index ---------- */
function log(t) { const el = $('#sync-log'); el.textContent = `${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} ${t}\n` + el.textContent.slice(0, 4000); }
async function runSync(why) {
  if (!sync.cfg.token) return;
  $('#sync-status').textContent = 'syncing…'; renderPills();
  const r = await sync.sync(log);
  $('#sync-status').textContent = `${r} (${why})`; $('#vault-count').textContent = `${vault.notes.size} notes`; renderPills(); renderDiag();
  if (!r.startsWith('failed') && r !== 'busy') vault.reindex(onIndex).catch((e) => log('search index: ' + e.message));
}
function scheduleSync() { clearTimeout(S.syncTimer); S.syncTimer = setTimeout(() => runSync('after a save'), 8000); renderPills(); }
function onIndex(done, total) { if (total) $('#sync-status').textContent = `search index: ${done}/${total}`; else if (!$('#sync-status').textContent.startsWith('search')) return; renderPills(); if (done === total) $('#sync-status').textContent = 'search index up to date'; }

/* ---------- status ---------- */
function pill(id, cls, text) { const el = $(id); el.className = `pill ${cls}`; $('em', el).textContent = text; }
function renderPills() {
  const m = llm.state; const label = llm.MODELS.find((x) => x.id === m.id)?.label || m.id;
  pill('#st-model', m.ready ? 'ok' : m.loading ? 'live' : 'warn', m.ready ? label : m.loading ? `${Math.round(m.progress * 100)}%` : 'OFF');
  pill('#st-link', navigator.onLine ? 'live' : 'warn', navigator.onLine ? (sync.state.busy ? 'SYNC' : 'ONLINE') : 'OFFLINE');
  const pending = [...vault.notes.values()].filter((n) => n.dirty).length;
  pill('#st-vault', pending ? 'warn' : vault.notes.size ? 'ok' : 'bad', `${vault.notes.size}${pending ? ` · ${pending} TO PUSH` : ''}${vault.embedState.total && vault.embedState.done < vault.embedState.total ? ' · INDEXING' : ''}`);
  $('#vault-count').textContent = `${vault.notes.size} notes · synced ${ago(sync.state.last || 0)}`;
}
async function renderDiag() {
  let est = ''; try { const e = await navigator.storage?.estimate?.(); if (e) est = `${(e.usage / 1e6).toFixed(0)} MB used of ${(e.quota / 1e9).toFixed(1)} GB`; } catch { /* none */ }
  $('#diag').textContent = [`WebGPU: ${navigator.gpu ? 'yes' : 'NO'}`, `storage: ${est || 'unknown'}`, `notes: ${vault.notes.size} · vectors: ${vault.vectors.size}`, `model: ${llm.state.id} · ${llm.state.ready ? 'ready' : 'not loaded'}`,
    `crashes: ${JSON.stringify(llm.crashes())}`, `last sync: ${ago(sync.state.last || 0)} · ${sync.state.lastResult || ''}`, `standalone: ${matchMedia('(display-mode: standalone)').matches}`].join('\n');
}

/* ---------- panes + wiring ---------- */
function showPane(p) {
  S.pane = p; $$('.pane').forEach((el) => el.classList.toggle('on', el.dataset.pane === p)); $$('#dock button').forEach((b) => b.classList.toggle('on', b.dataset.pane === p));
  $('#main').classList.toggle('wide-vault', p !== 'setup'); $('#main').classList.toggle('wide-setup', p === 'setup');
  if (p === 'setup') { renderModels(); renderDiag(); $('#repo').value = sync.cfg.repo; $('#name').value = S.name; $('#token').value = sync.cfg.token ? '••••••••' : ''; }
}
function wire() {
  $$('#dock button, .pill').forEach((b) => b.onclick = () => showPane(b.dataset.pane));
  $('#main').classList.add('wide-vault');
  $$('.kinds button').forEach((b) => b.onclick = () => { S.kind = b.dataset.k; $$('.kinds button').forEach((x) => x.classList.toggle('on', x === b)); $('#text').placeholder = { talk: 'Talk to HELEN…', note: 'A note for the vault…', remember: 'Something HELEN should remember…' }[S.kind]; });
  const ta = $('#text');
  ta.addEventListener('input', () => { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, innerHeight * .4) + 'px'; });
  ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#composer').requestSubmit(); } });
  $('#composer').onsubmit = async (e) => {
    e.preventDefault(); const text = ta.value.trim(); if (!text) return; ta.value = ''; ta.style.height = 'auto';
    if (S.kind === 'note') { const p = await vault.note(text); sys(`Saved note: ${p}`); scheduleSync(); return; }
    if (S.kind === 'remember') { try { const r = await vault.remember(text); sys(`${r.action}: ${vault.title(r.path)} (Memory)`); scheduleSync(); } catch (err) { toast(err.message, 5000); } return; }
    ask(text);
  };
  $('#stop').onclick = () => S.abort?.abort();
  $('#new-chat').onclick = async () => { await vault.chat.clear(); S.history = []; $('#chat').innerHTML = ''; sys('New conversation.'); };
  $('#chat').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-act]'); if (!b) return; const text = b.closest('.msg').dataset.text;
    if (b.dataset.act === 'copy') { try { await navigator.clipboard.writeText(text); toast('Copied'); } catch { toast('Copy refused'); } }
    else { const p = await vault.note(text, `HELEN ${vault.stamp()}`); toast(`Saved as ${vault.title(p)}`); scheduleSync(); }
  });
  $('#search').onsubmit = async (e) => {
    e.preventDefault(); const q = $('#q').value.trim(); if (!q) return;
    const ctx = await vault.recall(q, { memories: 8, notesN: 14 });
    const items = [...ctx.memories.map((m) => ({ ...m, k: 'MEMORY' })), ...ctx.notes.map((m) => ({ ...m, k: 'NOTE' }))];
    $('#results').innerHTML = items.length ? items.map((m) => `<button type="button" class="item" data-path="${esc(m.path)}"><span class="k">${m.k}</span><b>${esc(vault.title(m.path))}</b><small>${esc(vault.excerpt(m.path, 160))}</small></button>`).join('') : '<p class="dim">No match.</p>';
  };
  for (const id of ['#results', '#context']) $(id).addEventListener('click', (e) => { const it = e.target.closest('.item'); if (!it) return; const open = it.classList.toggle('open'); $('small', it).textContent = open ? (vault.notes.get(it.dataset.path)?.text || '') : vault.excerpt(it.dataset.path, 160); });
  $('#models').addEventListener('click', async (e) => { const b = e.target.closest('.choice'); if (!b) return; if (llm.state.ready && b.dataset.id !== llm.state.id) await llm.unload(); llm.choose(b.dataset.id); renderModels(); renderPills(); });
  $('#load-model').onclick = loadModel;
  $('#unload-model').onclick = async () => { await llm.unload(); renderPills(); renderModels(); toast('Model unloaded'); };
  $('#clear-model').onclick = async () => { try { await llm.deleteCache(llm.state.id); toast('Download deleted'); } catch (e) { toast(e.message); } renderModels(); renderPills(); };
  $('#save-token').onclick = () => { const t = $('#token').value.trim(); if (t && !t.startsWith('•')) sync.cfg.token = t; sync.cfg.repo = $('#repo').value; $('#token').value = sync.cfg.token ? '••••••••' : ''; toast('Saved on this phone'); runSync('token saved'); };
  $('#forget-token').onclick = () => { sync.cfg.token = ''; $('#token').value = ''; toast('Token forgotten'); };
  $('#sync-now').onclick = () => runSync('manual');
  $('#reindex').onclick = () => vault.reindex(onIndex, { force: true }).catch((e) => toast(e.message, 5000));
  $('#save-name').onclick = () => { S.name = $('#name').value.trim(); localStorage.setItem('helen-name', S.name); toast('Saved'); };
  addEventListener('online', () => { renderPills(); runSync('back online'); });
  addEventListener('offline', renderPills);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { renderPills(); if (Date.now() - sync.state.last > 10 * 60000) runSync('reopened'); } });
  setInterval(() => { if (!document.hidden && navigator.onLine) runSync('timer'); }, 10 * 60000);
}
init();
