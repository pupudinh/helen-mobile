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
export const state = { id: localStorage.getItem('helen-model') || MODELS[0].id, ready: false, loading: false, progress: 0, text: '', generating: false };

export const crashes = () => { try { return JSON.parse(localStorage.getItem(CRASHES) || '{}'); } catch { return {}; } };
export function bootCheck() {
  const was = localStorage.getItem(FLAG); if (!was) return null;
  const [id, phase] = was.split('|'); const c = crashes(); c[id] = (c[id] || 0) + 1; localStorage.setItem(CRASHES, JSON.stringify(c)); localStorage.removeItem(FLAG);
  return { id, phase, count: c[id] };
}
export const smaller = (id) => MODELS[Math.min(MODELS.length - 1, MODELS.findIndex((m) => m.id === id) + 1)] || MODELS[MODELS.length - 1];
export function choose(id) { state.id = id; localStorage.setItem('helen-model', id); }
export async function lib() { return (webllm ||= await import(CDN)); }
export async function hasCache(id) { try { return await (await lib()).hasModelInCache(id); } catch { return false; } }

export async function load(onProgress = () => {}) {
  if (state.ready && engine) return engine;
  if (!navigator.gpu) throw new Error('WebGPU is not available here. On iOS 26 it is on by default; if it was turned off: Settings → Apps → Safari → Advanced → Feature Flags → WebGPU.');
  const w = await lib();
  state.loading = true; state.progress = 0; state.text = 'starting…';
  localStorage.setItem(FLAG, `${state.id}|load`);
  try {
    engine = await w.CreateMLCEngine(state.id, {
      initProgressCallback: (p) => { state.progress = p.progress || 0; state.text = p.text || ''; onProgress(state); },
      logLevel: 'WARN',
    }, { context_window_size: 4096 });
    state.ready = true;
  } finally { state.loading = false; localStorage.removeItem(FLAG); }
  return engine;
}
export async function unload() { if (engine) { try { await engine.unload(); } catch { /* fine */ } } engine = null; state.ready = false; }
export async function deleteCache(id) { const w = await lib(); await unload(); await w.deleteModelAllInfoInCache(id); }

/** Stream her reply. Qwen3's "thinking" is turned off (small model, phone), and a stray <think> block is dropped anyway. */
export async function* chat(messages, { signal, maxTokens = 600 } = {}) {
  if (!engine) throw new Error('No model loaded.');
  state.generating = true; localStorage.setItem(FLAG, `${state.id}|generate`);
  try {
    const stream = await engine.chat.completions.create({ messages, stream: true, temperature: 0.6, top_p: 0.9, max_tokens: maxTokens, extra_body: { enable_thinking: false } });
    let inThink = false;
    for await (const chunk of stream) {
      if (signal?.aborted) { try { await engine.interruptGenerate(); } catch { /* done */ } break; }
      let d = chunk.choices?.[0]?.delta?.content || '';
      if (!d) continue;
      if (d.includes('<think>')) { inThink = true; d = d.split('<think>')[0]; }
      if (inThink) { if (d.includes('</think>')) { inThink = false; d = d.split('</think>')[1] || ''; } else continue; }
      if (d) yield d;
    }
  } finally { state.generating = false; localStorage.removeItem(FLAG); }
}
export async function stats() { try { return await engine?.runtimeStatsText(); } catch { return ''; } }
