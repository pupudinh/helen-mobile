# HELEN Mobile

An installable web app (PWA) that runs a small language model **entirely on the phone** with WebGPU, and keeps a
personal notes vault with it: offline chat, keyword + semantic search over the notes, saving notes and memories in
plain markdown, and two-way sync of the vault with a private GitHub repository when the phone is online.

Nothing personal lives in this repository: the assistant's persona, the user's name and all notes come from the
private vault the app syncs with, and the GitHub token is stored only on the phone.

- Model: [WebLLM](https://github.com/mlc-ai/web-llm) (Qwen3 1.7B by default; Qwen3 4B and Qwen2.5 1.5B selectable)
- Embeddings: [transformers.js](https://github.com/huggingface/transformers.js) with all-MiniLM-L6-v2 (~23 MB)
- Storage: IndexedDB for notes and vectors; the service worker keeps the app and its libraries for airplane mode
- Sync: GitHub REST API with a fine-grained token limited to one repository; clashes keep both versions, nothing is deleted silently

Open it over HTTPS (GitHub Pages works), add it to the Home Screen, pick a model, enter the token.
