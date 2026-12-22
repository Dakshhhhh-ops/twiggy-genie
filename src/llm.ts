import { setTimeout as sleep } from 'node:timers/promises';
import { AppError } from './rules.ts';

export interface ToolCall { id: string; type: 'function'; function: { name: string; arguments: string } }
export type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string; tool_calls?: ToolCall[]; shown?: string } // shown: what the person read, when the model must read something else
  | { role: 'tool'; tool_call_id: string; content: string };
export interface Tool { type: 'function'; function: { name: string; description: string; parameters: unknown } }
export interface Reply { content: string; tool_calls?: ToolCall[]; model?: string; usage?: { input: number; output: number } }
/** onText gets the answer piece by piece and returns true when the person can now see some of it. An empty piece means the answer starts again: forget any text not shown yet. */
export type Llm = (messages: ChatMessage[], tools: Tool[], onText: (delta: string) => boolean | void, options?: { mustUseTool?: boolean; noWait?: boolean }) => Promise<Reply>;

const MAX_TOKENS = 1024; // Room for a short reply with tool calls and the model's hidden reasoning, which counts too.
const TIMEOUT_MS = 20_000; // For one request, from the question to the last word of the answer.

/** Any OpenAI-compatible API. Each model has its own free quota, so when one is used up or down, the next takes over. */
export function createLlm(env: NodeJS.ProcessEnv = process.env): Llm {
  const base = env.LLM_BASE_URL || 'https://api.groq.com/openai/v1';
  const models = (env.LLM_MODELS || 'openai/gpt-oss-120b,qwen/qwen3.8-27b,openai/gpt-oss-20b').split(',').map((m) => m.trim());
  return async function ask(messages, tools, onText, options = {}): Promise<Reply> {
    let retryIn = Infinity;
    for (const model of models) {
      let shown = false;
      try {
        const res = await fetch(`${base}/chat/completions`, {
          method: 'POST',
          signal: AbortSignal.timeout(TIMEOUT_MS),
          headers: { 'content-type': 'application/json', authorization: `Bearer ${env.GROQ_API_KEY ?? ''}` },
          body: JSON.stringify({
            model, messages, tools, temperature: 0.2, max_tokens: MAX_TOKENS, stream: true, stream_options: { include_usage: true },
            ...(options.mustUseTool && { tool_choice: 'required' }),
            ...(model.includes('gpt-oss') && { reasoning_effort: 'low' }),
          }),
        });
        const wait = parseFloat(res.headers.get('retry-after') ?? ''); // Seconds. A date or no header gives NaN, and then we do not wait for this model.
        if (res.status === 429 && wait >= 0) retryIn = Math.min(retryIn, wait);
        if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
        return { ...(await readStream(res, (d) => { if (onText(d)) shown = true; })), model };
      } catch (e) {
        console.warn(`${model} failed: ${(e as Error).message}`);
        if (shown) throw busy(); // The person has read part of this answer, so a second one would confuse them.
        onText(''); // Nothing was shown: the next model starts with a clean page.
      }
    }
    // Free quotas refill within seconds, so one short wait beats an error.
    if (options.noWait || retryIn > 20) throw busy();
    await sleep(retryIn * 1000 + 250);
    return ask(messages, tools, onText, { ...options, noWait: true });
  };
}

const busy = () => new AppError('genie_busy', 'Genie is busy right now. Please try again in a minute. Your cart is safe.', 503);

async function* linesOf(res: Response) {
  const decoder = new TextDecoder();
  let rest = '';
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    const lines = (rest + decoder.decode(chunk, { stream: true })).split('\n');
    rest = lines.pop()!;
    yield* lines;
  }
  yield rest; // The last line may come without a line break.
}

async function readStream(res: Response, onText: (d: string) => void): Promise<Reply> {
  const calls: ToolCall[] = [];
  const usage = { input: 0, output: 0 };
  let content = '';
  for await (const line of linesOf(res)) {
    const data = /^data:\s*(.+)/.exec(line)?.[1]; // The space after the colon is optional.
    if (!data || data.startsWith('[DONE]')) continue;
    const event = JSON.parse(data);
    if (event.error) throw new Error(event.error.message);
    const u = event.usage ?? event.x_groq?.usage;
    if (u) Object.assign(usage, { input: u.prompt_tokens, output: u.completion_tokens });
    if (event.choices?.[0]?.finish_reason === 'length') throw new Error('the answer was cut off');
    const delta = event.choices?.[0]?.delta;
    if (delta?.content) { content += delta.content; onText(delta.content); }
    for (const t of delta?.tool_calls ?? []) {
      const c = (calls[t.index ?? 0] ??= { id: t.id, type: 'function', function: { name: '', arguments: '' } });
      c.function.name += t.function?.name ?? '';
      c.function.arguments += t.function?.arguments ?? '';
    }
  }
  return { content, usage, ...(calls.length && { tool_calls: calls.filter(Boolean) }) }; // The model may skip a number.
}
