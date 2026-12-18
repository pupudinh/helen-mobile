/* The model on the phone, through WebLLM (WebGPU). Weights download once from Hugging Face into the browser's cache
   and load from there afterwards, airplane mode included.
   Memory guard: Safari kills a page that takes too much memory, and it does so without an error, by reloading the
   tab. So a flag is set while a model loads or generates; if the app starts with the flag still set, that model
   crashed the page and the app says so and suggests the next smaller one. */
export const MODELS = [
  { id: 'Qwen3-1.7B-q4f16_1-MLC', label: 'Qwen3 1.7B', note: 'default · ~1.1 GB download · fits comfortably', mb: 2037 },
  { id: 'Qwen3-4B-q4f16_1-MLC', label: 'Qwen3 4B', note: 'full · ~2.4 GB download · may hit Safari’s memory limit', mb: 3432 },
  { id: 'Qwen2.5-1.5B-Instruct-q4f16_1-MLC', label: 'Qwen2.5 1.5B', note: 'fallback · ~0.9 GB download · lightest', mb: 1630 },
];
const CDN = 'https://esm.run/@mlc-ai/web-llm@0.2.89';
const FLAG = 'helen-model-active', CRASHES = 'helen-model-crashes';
let webllm, engine;
export const state = { id: localStorage.getItem('helen-model') || MODELS[0].id, ready: false, loading: false, progress: 0, text: '', generating: false, thought: 0 };

// A deliberate reload (or closing the app) mid-generation is not a crash: Safari runs pagehide for those, never for a memory kill.
addEventListener('pagehide', () => localStorage.removeItem(FLAG));
export const crashes = () => { try { return JSON.parse(localStorage.getItem(CRASHES) || '{}'); } catch { return {}; } };
export function bootCheck() {
  const was = localStorage.getItem(FLAG); if (!was) return null;
  const [id, phase] = was.split('|'); const c = crashes(); c[id] = (c[id] || 0) + 1; localStorage.setItem(CRASHES, JSON.stringify(c)); localStorage.removeItem(FLAG);
  return { id, phase, count: c[id] };
}
export const smaller = (id) => MODELS[Math.min(MODELS.length - 1, MODELS.findIndex((m) => m.id === id) + 1)] || MODELS[MODELS.length - 1];
export function choose(id) { state.id = id; localStorage.setItem('helen-model', id); }
export async function lib() { return (webllm ||= await import(CDN)); }
// Weights live in IndexedDB (not the Cache API): the same store on every browser, and what every check and delete below uses.
const appConfig = async () => ({ ...(await lib()).prebuiltAppConfig, useIndexedDBCache: true });
export async function hasCache(id) { try { return await (await lib()).hasModelInCache(id, await appConfig()); } catch { return false; } }

export async function load(onProgress = () => {}) {
  if (state.ready && engine) return engine;
  if (!navigator.gpu) throw new Error('WebGPU is not available here. On iOS 26 it is on by default; if it was turned off: Settings → Apps → Safari → Advanced → Feature Flags → WebGPU.');
  const w = await lib();
  state.loading = true; state.progress = 0; state.text = 'starting…';
  localStorage.setItem(FLAG, `${state.id}|load`);
  try {
    engine = await w.CreateMLCEngine(state.id, {
      appConfig: await appConfig(),
      initProgressCallback: (p) => { state.progress = p.progress || 0; state.text = p.text || ''; onProgress(state); },
      logLevel: 'WARN',
    }, { context_window_size: 4096 });
    state.ready = true;
  } finally { state.loading = false; localStorage.removeItem(FLAG); }
  return engine;
}
export async function unload() { if (engine) { try { await engine.unload(); } catch { /* fine */ } } engine = null; state.ready = false; }
export async function deleteCache(id) { const w = await lib(); await unload(); await w.deleteModelAllInfoInCache(id, await appConfig()); }

/** Stream her reply. Qwen3's "thinking" is asked off; whatever still arrives inside <think>…</think> is kept out of
    the reply (the tags can be split across chunks, so the visible text is always derived from the whole raw text). */
const visible = (raw) => raw.replace(/<think>[\s\S]*?<\/think>\s*/g, '').replace(/<think>[\s\S]*$/, '');
export async function* chat(messages, { signal, maxTokens = 700 } = {}) {
  if (!engine) throw new Error('No model loaded.');
  state.generating = true; state.thought = 0; state.rawHead = ''; localStorage.setItem(FLAG, `${state.id}|generate`);
  try {
    const stream = await engine.chat.completions.create({ messages, stream: true, temperature: 0.6, top_p: 0.9, max_tokens: maxTokens, extra_body: { enable_thinking: false } });
    let raw = '', sent = '';
    for await (const chunk of stream) {
      if (signal?.aborted) { try { await engine.interruptGenerate(); } catch { /* done */ } break; }
      const d = chunk.choices?.[0]?.delta?.content || '';
      if (!d) continue;
      raw += d; if (!state.rawHead) state.rawHead = raw.slice(0, 80);
      const vis = visible(raw); state.thought = raw.length - vis.length;
      const delta = vis.slice(sent.length); sent = vis;
      if (delta) yield delta;
    }
  } finally { state.generating = false; localStorage.removeItem(FLAG); }
}
export async function stats() { try { return await engine?.runtimeStatsText(); } catch { return ''; } }
