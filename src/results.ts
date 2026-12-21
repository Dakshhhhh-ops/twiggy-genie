// What evals/run.ts saved, for the public page. The file is missing until a full run is published, and the page says so.
import { readFile } from 'node:fs/promises';

export const RESULTS_FILE = new URL('../evals/results.json', import.meta.url);

export async function evalResults(file: URL = RESULTS_FILE) {
  let text: string;
  try { text = await readFile(file, 'utf8'); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { published: false as const };
    throw e;
  }
  const intents = JSON.parse(await readFile(new URL('../data/intents.json', import.meta.url), 'utf8')) as unknown[];
  const runs = (JSON.parse(text) as any[]).map(({ id, text, city, success, violations, problems, reply, toolCalls, ms, usd }) =>
    ({ id, text, city, success, violations, problems, reply, toolCalls, ms, usd }));
  return { published: true as const, intents: intents.length, runs };
}
