const OLLAMA_BASE = "http://127.0.0.1:11434";
// 60 s suits the web app. The nightly workers raise it with OLLAMA_TIMEOUT_MS: the shared model only
// partly fits the 6 GB GPU, so a call can take minutes while the video pipeline is rendering.
const timeoutMs = () => Number(process.env.OLLAMA_TIMEOUT_MS) || 60_000;

async function callOllama(prompt: string, model: string): Promise<string> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs());
  try {
    const res = await fetch(`${OLLAMA_BASE}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, prompt, stream: false, think: false }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`Ollama error: ${res.status}`);
    const data = await res.json();
    return data.response as string;
  } finally {
    clearTimeout(timeout);
  }
}

export async function askQwen(prompt: string, model = process.env.OLLAMA_MODEL ?? "qwen3:14b"): Promise<string> {
  try {
    return await callOllama(prompt, model);
  } catch (err) {
    // One retry — Ollama is a shared, contended resource overnight; a single
    // dropped/aborted request shouldn't kill an entire unattended batch run.
    console.warn(`Ollama call failed, retrying once: ${err instanceof Error ? err.message : err}`);
    return callOllama(prompt, model);
  }
}

export async function getPhonetics(word: string, language = "Kikuyu"): Promise<{
  ipa: string;
  guide: string;
  example: string;
} | null> {
  const prompt = `You are a ${language} language expert. Given the ${language} word "${word}", provide:
1. IPA phonetic transcription
2. Simple English pronunciation guide (syllable by syllable, e.g. "nee-WEH-ga")
3. One short example sentence using the word with English translation

Respond ONLY with valid JSON in this exact format:
{"ipa":"...","guide":"...","example":"..."}`;

  try {
    const raw = await askQwen(prompt);
    const match = raw.match(/\{[^}]+\}/s);
    if (!match) return null;
    return JSON.parse(match[0]);
  } catch {
    return null;
  }
}
