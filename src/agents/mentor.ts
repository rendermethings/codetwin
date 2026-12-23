import { Ollama } from 'ollama';
import OpenAI from 'openai';
import { LocalIndex } from 'vectra';
import {
  EMBEDDING_DIMENSIONS,
  defaultIndexPath,
  embedText,
  readIndexMeta,
  type ChunkMetadata,
  type IndexMeta,
} from './indexer.js';
import { formatError, logger as defaultLogger, type Logger } from '../utils/logger.js';

export type LlmProviderChoice = 'auto' | 'ollama' | 'openai';
export type LlmProviderName = 'ollama' | 'openai';

export type AgentErrorCode =
  | 'NO_INDEX'
  | 'NO_PROVIDER'
  | 'PROVIDER_ERROR'
  | 'INVALID_MODEL_OUTPUT'
  | 'INVALID_INPUT'
  | 'UNKNOWN';

/** Error with a small machine-readable code so the CLI can choose a fallback. */
export class AgentError extends Error {
  constructor(
    message: string,
    readonly code: AgentErrorCode = 'UNKNOWN',
  ) {
    super(message);
    this.name = 'AgentError';
  }
}

export interface LlmSettings {
  /** "auto" tries Ollama first, then OpenAI when OPENAI_API_KEY is set. */
  provider?: LlmProviderChoice;
  ollamaHost?: string;
  ollamaModel?: string;
  openaiApiKey?: string;
  openaiBaseUrl?: string;
  openaiModel?: string;
  timeoutMs?: number;
}

export type ChatMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string };

export interface ChatOutcome {
  content: string;
  provider: LlmProviderName;
  model: string;
}

export interface RetrievedChunk {
  id: string;
  path: string;
  startLine: number;
  endLine: number;
  language: string;
  symbol: string;
  text: string;
  score: number;
}

export interface SourceCitation {
  path: string;
  startLine: number;
  endLine: number;
  symbol: string;
}

export interface MentorOptions extends LlmSettings {
  /** Vectra index folder. Defaults to <cwd>/.codetwin/vectra. */
  indexPath?: string;
  /** Number of chunks to retrieve. Defaults to 6. */
  topK?: number;
  logger?: Logger;
}

export interface MentorResult {
  question: string;
  repository: string;
  answer: string;
  citations: SourceCitation[];
  sources: RetrievedChunk[];
  provider: LlmProviderName;
  model: string;
}

interface ResolvedLlmSettings {
  provider: LlmProviderChoice;
  ollamaHost: string;
  ollamaModel: string;
  openaiApiKey: string;
  openaiBaseUrl: string;
  openaiModel: string;
  timeoutMs: number;
}

const DEFAULT_OLLAMA_HOST = 'http://127.0.0.1:11434';
const DEFAULT_OLLAMA_MODEL = 'qwen2.5-coder:7b';
const DEFAULT_OPENAI_MODEL = 'gpt-4o-mini';
const DEFAULT_TIMEOUT_MS = 60_000;
const OLLAMA_REACHABLE_TIMEOUT_MS = 1500;
const MAX_SOURCE_CHARS = 1800;

const MENTOR_SYSTEM_PROMPT = `You are CodeTwin, a patient senior developer who helps new contributors understand a repository.

Follow these rules:
- Use ONLY the repository context provided in the user message.
- Cite every important claim with the file path and line range, in the form path:start-end (for example src/notes.ts:22-41).
- Never invent files, functions, line numbers, or code that are not in the context.
- If the context is not enough to answer, say "I'm not sure about this part of the codebase." and explain what is missing.
- Give a short direct answer, then numbered steps that walk through the code in execution order.
- Finish with a "Sources" section that lists the cited file paths and line ranges.
- Keep the answer concise and practical for a first-time contributor.`;

function readPositiveInteger(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function normalizeOllamaHost(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim().replace(/\/+$/, '');
  if (trimmed === '') return DEFAULT_OLLAMA_HOST;
  return /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
}

function resolveLlmSettings(settings: LlmSettings): ResolvedLlmSettings {
  const requested = (settings.provider ?? process.env.CODETWIN_LLM ?? 'auto').trim().toLowerCase();
  if (requested !== 'auto' && requested !== 'ollama' && requested !== 'openai') {
    throw new AgentError(
      `CODETWIN_LLM must be "auto", "ollama", or "openai", but got "${requested}". Use --mock to skip model calls.`,
      'NO_PROVIDER',
    );
  }

  return {
    provider: requested,
    ollamaHost: normalizeOllamaHost(settings.ollamaHost ?? process.env.OLLAMA_HOST ?? process.env.OLLAMA_BASE_URL),
    ollamaModel:
      settings.ollamaModel?.trim() ||
      process.env.OLLAMA_MODEL?.trim() ||
      process.env.CODETWIN_OLLAMA_MODEL?.trim() ||
      DEFAULT_OLLAMA_MODEL,
    openaiApiKey: settings.openaiApiKey?.trim() ?? process.env.OPENAI_API_KEY?.trim() ?? '',
    openaiBaseUrl: (settings.openaiBaseUrl ?? process.env.OPENAI_BASE_URL ?? '').trim().replace(/\/+$/, ''),
    openaiModel:
      settings.openaiModel?.trim() ||
      process.env.OPENAI_MODEL?.trim() ||
      process.env.CODETWIN_OPENAI_MODEL?.trim() ||
      DEFAULT_OPENAI_MODEL,
    timeoutMs: settings.timeoutMs ?? readPositiveInteger(process.env.CODETWIN_LLM_TIMEOUT_MS, DEFAULT_TIMEOUT_MS),
  };
}

function mergeAbortSignals(primary: AbortSignal, secondary: AbortSignal): AbortSignal {
  const controller = new AbortController();
  const abort = () => controller.abort();

  if (primary.aborted || secondary.aborted) {
    controller.abort();
    return controller.signal;
  }
  primary.addEventListener('abort', abort, { once: true });
  secondary.addEventListener('abort', abort, { once: true });
  return controller.signal;
}

/**
 * Run one Ollama request with a real abort signal.
 * The ollama client's abort() only stops streamed requests, so non-stream
 * calls need a custom fetch tied to our AbortController. Without that, a
 * stalled server leaves the socket open and the CLI process does not exit.
 */
async function withOllamaClient<T>(
  host: string,
  timeoutMs: number,
  operation: (client: Ollama) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const fetchWithAbort: typeof fetch = (input, init) => {
    const signal = init?.signal ? mergeAbortSignals(init.signal, controller.signal) : controller.signal;
    return fetch(input, { ...(init ?? {}), signal });
  };
  const client = new Ollama({ host, fetch: fetchWithAbort });
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    return await Promise.race([
      operation(client),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error(`Request to Ollama timed out after ${Math.max(1, Math.round(timeoutMs / 1000))}s.`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function isOllamaReachable(host: string): Promise<boolean> {
  try {
    await withOllamaClient(host, OLLAMA_REACHABLE_TIMEOUT_MS, (client) => client.list());
    return true;
  } catch {
    return false;
  }
}

/**
 * Send chat messages to the configured model.
 * "auto" tries a reachable Ollama server first, then OpenAI when a key exists.
 * Errors carry a clear code so the CLI can fall back to mock data safely.
 */
export async function chatWithFallback(messages: ChatMessage[], settings: LlmSettings = {}): Promise<ChatOutcome> {
  const config = resolveLlmSettings(settings);
  const failures: string[] = [];

  if (config.provider === 'auto' || config.provider === 'ollama') {
    const reachable = await isOllamaReachable(config.ollamaHost);

    if (!reachable) {
      failures.push(`Ollama is not reachable at ${config.ollamaHost}`);
      if (config.provider === 'ollama') {
        throw new AgentError(
          `Ollama is not reachable at ${config.ollamaHost}. Start Ollama, run "ollama pull ${config.ollamaModel}", or use --mock.`,
          'NO_PROVIDER',
        );
      }
    } else {
      try {
        const response = await withOllamaClient(config.ollamaHost, config.timeoutMs, (client) =>
          client.chat({
            model: config.ollamaModel,
            messages,
            stream: false,
            options: { temperature: 0.2 },
          }),
        );
        const content = response.message.content.trim();
        if (content !== '') {
          return { content, provider: 'ollama', model: response.model || config.ollamaModel };
        }
        failures.push(`Ollama model "${config.ollamaModel}" returned an empty response`);
      } catch (error) {
        failures.push(`Ollama request failed (${formatError(error)})`);
      }
    }
  }

  if (config.provider === 'auto' || config.provider === 'openai') {
    if (config.openaiApiKey === '') {
      failures.push('OPENAI_API_KEY is not set');
      if (config.provider === 'openai') {
        throw new AgentError(
          'OpenAI needs OPENAI_API_KEY. Set it in your environment, switch to Ollama, or use --mock.',
          'NO_PROVIDER',
        );
      }
    } else {
      try {
        const client = new OpenAI({
          apiKey: config.openaiApiKey,
          timeout: config.timeoutMs,
          maxRetries: 0,
          ...(config.openaiBaseUrl === '' ? {} : { baseURL: config.openaiBaseUrl }),
        });
        const completion = await client.chat.completions.create({
          model: config.openaiModel,
          messages,
          temperature: 0.2,
        });
        const content = completion.choices[0]?.message?.content?.trim() ?? '';
        if (content !== '') {
          return { content, provider: 'openai', model: completion.model || config.openaiModel };
        }
        failures.push(`OpenAI model "${config.openaiModel}" returned an empty response`);
      } catch (error) {
        failures.push(`OpenAI request failed (${formatError(error)})`);
      }
    }
  }

  const onlyUnavailable = failures.every(
    (failure) => failure.includes('is not reachable') || failure.includes('is not set'),
  );
  const code: AgentErrorCode = config.provider === 'auto' && onlyUnavailable ? 'NO_PROVIDER' : 'PROVIDER_ERROR';

  throw new AgentError(
    `No AI response was produced. ${failures.join('; ')}. ` +
      `Start Ollama and pull "${config.ollamaModel}", set OPENAI_API_KEY, or run with --mock.`,
    code,
  );
}

/** Format retrieved chunks as numbered context blocks with exact file and line headers. */
export function formatContext(chunks: RetrievedChunk[], maxCharsPerChunk: number = MAX_SOURCE_CHARS): string {
  return chunks
    .map((chunk, index) => {
      const symbol = chunk.symbol === '' ? '' : `, symbol ${chunk.symbol}`;
      const header = `[${index + 1}] ${chunk.path}:${chunk.startLine}-${chunk.endLine}${symbol} (${chunk.language}, relevance ${chunk.score.toFixed(3)})`;
      const text =
        chunk.text.length > maxCharsPerChunk
          ? `${chunk.text.slice(0, maxCharsPerChunk)}\n... [truncated]`
          : chunk.text;
      return `--- SOURCE ${header} ---\n${text}`;
    })
    .join('\n\n');
}

/** Search the local Vectra index using the same hash embedding as the indexer. */
export async function retrieveChunks(
  query: string,
  indexPath: string,
  topK = 6,
): Promise<{ meta: IndexMeta; chunks: RetrievedChunk[] }> {
  const meta = await readIndexMeta(indexPath);
  if (meta === null) {
    throw new AgentError(
      `No CodeTwin index was found near "${indexPath}". Run "codetwin index <path>" first, or use --mock.`,
      'NO_INDEX',
    );
  }

  const index = new LocalIndex<ChunkMetadata>(indexPath);
  let created = false;
  try {
    created = await index.isIndexCreated();
  } catch (error) {
    throw new AgentError(
      `Could not open the vector index at "${indexPath}": ${formatError(error)}. Run "codetwin index <path>" again or use --mock.`,
      'NO_INDEX',
    );
  }
  if (!created) {
    throw new AgentError(
      `The vector index at "${indexPath}" is missing. Run "codetwin index <path>" first, or use --mock.`,
      'NO_INDEX',
    );
  }

  const dimensions =
    Number.isInteger(meta.embeddingDimensions) && meta.embeddingDimensions > 0
      ? meta.embeddingDimensions
      : EMBEDDING_DIMENSIONS;
  const queryVector = embedText(query, dimensions);
  const limit = Math.max(1, Math.min(20, Math.floor(topK)));

  let results;
  try {
    results = await index.queryItems(queryVector, query, limit);
  } catch (error) {
    throw new AgentError(
      `The vector search failed: ${formatError(error)}. Run "codetwin index <path>" again or use --mock.`,
      'NO_INDEX',
    );
  }

  const chunks: RetrievedChunk[] = [];
  for (const result of results) {
    const metadata = result.item.metadata;
    const text = typeof metadata.text === 'string' ? metadata.text : '';
    if (text.trim() === '') continue;

    chunks.push({
      id: result.item.id || `source-${chunks.length + 1}`,
      path: typeof metadata.path === 'string' && metadata.path !== '' ? metadata.path : 'unknown',
      startLine: typeof metadata.startLine === 'number' ? metadata.startLine : 1,
      endLine: typeof metadata.endLine === 'number' ? metadata.endLine : 1,
      language: typeof metadata.language === 'string' ? metadata.language : 'text',
      symbol: typeof metadata.symbol === 'string' ? metadata.symbol : '',
      text,
      score: Math.round(result.score * 1000) / 1000,
    });
  }

  if (chunks.length === 0) {
    throw new AgentError(
      `The vector index at "${indexPath}" has no readable chunks. Run "codetwin index <path>" again.`,
      'NO_INDEX',
    );
  }

  return { meta, chunks };
}

function buildMentorPrompt(question: string, meta: IndexMeta, chunks: RetrievedChunk[]): string {
  return [
    `Repository: ${meta.repository}`,
    `Indexed at: ${meta.indexedAt}`,
    '',
    'Question:',
    question,
    '',
    'Repository context (the only source of truth):',
    formatContext(chunks),
    '',
    'Answer the question now. Cite files as path:start-end and finish with a "Sources" section.',
  ].join('\n');
}

function buildCitations(chunks: RetrievedChunk[]): SourceCitation[] {
  const citations: SourceCitation[] = [];
  const seen = new Set<string>();

  for (const chunk of chunks) {
    const key = `${chunk.path}:${chunk.startLine}-${chunk.endLine}`;
    if (seen.has(key)) continue;
    seen.add(key);
    citations.push({
      path: chunk.path,
      startLine: chunk.startLine,
      endLine: chunk.endLine,
      symbol: chunk.symbol,
    });
  }
  return citations;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function citesKnownSource(answer: string, citations: SourceCitation[]): boolean {
  return citations.some((citation) =>
    new RegExp(`${escapeRegExp(citation.path)}:\\d+`).test(answer),
  );
}

/** If the model ignored the citation rule, add the retrieved source list. */
function ensureAnswerCitesSources(answer: string, citations: SourceCitation[]): string {
  if (citations.length === 0 || citesKnownSource(answer, citations)) return answer;
  const lines = citations.map((citation) => `- ${citation.path}:${citation.startLine}-${citation.endLine}`);
  return `${answer}\n\nSources\n${lines.join('\n')}`;
}

/**
 * MENTOR_AGENT: retrieves relevant chunks from the local vector index, formats
 * them with exact file and line headers, and asks the LLM for a cited answer.
 */
export class MentorAgent {
  private readonly logger: Logger;

  constructor(private readonly options: MentorOptions = {}) {
    this.logger = options.logger ?? defaultLogger;
  }

  async ask(question: string): Promise<MentorResult> {
    const cleanQuestion = question.trim();
    if (cleanQuestion === '') {
      throw new AgentError('Please provide a question for CodeTwin.', 'INVALID_INPUT');
    }

    try {
      const indexPath = this.options.indexPath ?? defaultIndexPath();
      const { meta, chunks } = await retrieveChunks(cleanQuestion, indexPath, this.options.topK ?? 6);
      const messages: ChatMessage[] = [
        { role: 'system', content: MENTOR_SYSTEM_PROMPT },
        { role: 'user', content: buildMentorPrompt(cleanQuestion, meta, chunks) },
      ];
      const outcome = await chatWithFallback(messages, this.options);
      const citations = buildCitations(chunks);
      const result: MentorResult = {
        question: cleanQuestion,
        repository: meta.repository,
        answer: ensureAnswerCitesSources(outcome.content, citations),
        citations,
        sources: chunks,
        provider: outcome.provider,
        model: outcome.model,
      };

      this.logger.debug(
        `Mentor answered with ${outcome.provider}:${outcome.model} using ${chunks.length} source chunks.`,
      );
      return result;
    } catch (error) {
      if (error instanceof AgentError) throw error;
      throw new AgentError(`Could not answer the question: ${formatError(error)}`, 'UNKNOWN');
    }
  }
}
