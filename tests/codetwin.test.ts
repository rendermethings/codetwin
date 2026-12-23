import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { IndexerAgent, chunkText, embedText, readIndexMeta } from '../src/agents/indexer.js';
import { AgentError, MentorAgent, chatWithFallback, retrieveChunks } from '../src/agents/mentor.js';
import { ScaffolderAgent } from '../src/agents/scaffolder.js';
import {
  DEFAULT_MOCK_FEATURE,
  DEFAULT_MOCK_QUESTION,
  createMockIndexResponse,
  createMockMentorResponse,
  createMockScaffoldResponse,
} from '../src/utils/mockData.js';
import { Logger } from '../src/utils/logger.js';

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const tsxLoaderUrl = pathToFileURL(require.resolve('tsx')).href;
const projectRoot = process.cwd();
const tempDirs: string[] = [];
const servers: http.Server[] = [];
const quietLogger = new Logger({ level: 'silent' });

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'codetwin-test-'));
  tempDirs.push(dir);
  return dir;
}

function startServer(handler: http.RequestListener): Promise<string> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    servers.push(server);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('Could not read the test server address.'));
        return;
      }
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

async function getClosedUrl(): Promise<string> {
  const url = await startServer((_request, response) => response.end());
  const server = servers.pop();
  if (server !== undefined) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  return url;
}

async function readBody(request: http.IncomingMessage): Promise<string> {
  const parts: Buffer[] = [];
  for await (const chunk of request) {
    parts.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(parts).toString('utf8');
}

interface OllamaStubOptions {
  stallChat?: boolean;
  onStalledClose?: () => void;
}

async function startOllamaStub(chatContent: string, options: OllamaStubOptions = {}): Promise<string> {
  return startServer(async (request, response) => {
    const requestPath = request.url ?? '';

    if (request.method === 'GET' && requestPath === '/api/tags') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ models: [] }));
      return;
    }

    if (request.method === 'POST' && requestPath === '/api/chat') {
      const raw = await readBody(request);
      if (options.stallChat) {
        response.on('close', () => options.onStalledClose?.());
        return;
      }
      const body = JSON.parse(raw) as { model?: string };
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          model: body.model ?? 'qwen2.5-coder:7b',
          created_at: '2026-12-23T00:00:00.000Z',
          message: { role: 'assistant', content: chatContent },
          done: true,
          done_reason: 'stop',
        }),
      );
      return;
    }

    response.writeHead(404, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: 'not found' }));
  });
}

async function createIndexedRepo(): Promise<string> {
  const temp = await makeTempDir();
  const repo = path.join(temp, 'repo');
  const indexPath = path.join(temp, 'index', 'vectra');
  await mkdir(path.join(repo, 'src'), { recursive: true });
  await writeFile(
    path.join(repo, 'src', 'math.ts'),
    'export function add(left: number, right: number): number {\n  return left + right;\n}\n',
  );
  await writeFile(path.join(repo, 'README.md'), '# Math helpers\n\nUse add(2, 3) to get 5.\n');
  await new IndexerAgent({ rootDir: repo, indexPath, logger: quietLogger }).index();
  return indexPath;
}

async function createCliFixture(): Promise<string> {
  const cwd = await makeTempDir();
  const repo = path.join(cwd, 'repo');
  const indexPath = path.join(cwd, '.codetwin', 'vectra');
  await mkdir(path.join(repo, 'src'), { recursive: true });
  await writeFile(
    path.join(repo, 'src', 'math.ts'),
    'export function add(left: number, right: number): number {\n  return left + right;\n}\n',
  );
  await new IndexerAgent({ rootDir: repo, indexPath, logger: quietLogger }).index();
  return cwd;
}

function runCli(cwd: string, args: string[], env: Record<string, string> = {}) {
  return execFileAsync(
    process.execPath,
    ['--import', tsxLoaderUrl, path.join(projectRoot, 'src', 'index.ts'), ...args],
    {
      cwd,
      env: { ...process.env, OPENAI_API_KEY: '', CODETWIN_LLM: 'auto', ...env },
      timeout: 30_000,
    },
  );
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('local embeddings and chunking', () => {
  it('creates deterministic, normalized 384-dimension embeddings', () => {
    const first = embedText('function add(left, right) { return left + right; }');
    const second = embedText('function add(left, right) { return left + right; }');

    expect(first).toEqual(second);
    expect(first).toHaveLength(384);
    const norm = Math.sqrt(first.reduce((sum, value) => sum + value * value, 0));
    expect(norm).toBeCloseTo(1, 9);
  });

  it('splits markdown by headings and keeps line numbers', () => {
    const chunks = chunkText('# Title\n\nOne.\n\n## Details\n\nTwo.\n', 'doc.md');

    expect(chunks).toHaveLength(2);
    expect(chunks.map((chunk) => chunk.symbol)).toEqual(['Title', 'Details']);
    expect(chunks[0]).toMatchObject({ startLine: 1 });
    expect(chunks[1]).toMatchObject({ startLine: 5 });
    expect(chunks[0]?.text).toContain('One.');
    expect(chunks[1]?.text).toContain('Two.');
  });
});

describe('IndexerAgent', () => {
  it('indexes text files, skips noise, and retrieves the right file', async () => {
    const temp = await makeTempDir();
    const repo = path.join(temp, 'repo');
    const indexPath = path.join(temp, 'index', 'vectra');

    await mkdir(path.join(repo, 'src'), { recursive: true });
    await mkdir(path.join(repo, 'node_modules', 'pkg'), { recursive: true });
    await writeFile(
      path.join(repo, 'src', 'math.ts'),
      'export function add(left: number, right: number): number {\n  return left + right;\n}\n',
    );
    await writeFile(path.join(repo, 'README.md'), '# Math helpers\n\nUse add(2, 3) to get 5.\n');
    await writeFile(path.join(repo, '.env'), 'API_KEY=should-not-be-indexed\n');
    await writeFile(path.join(repo, '.env.example'), 'API_KEY=change-me\n');
    await writeFile(path.join(repo, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n');
    await writeFile(path.join(repo, 'src', 'empty.ts'), '');

    const indexer = new IndexerAgent({ rootDir: repo, indexPath, logger: quietLogger });
    const result = await indexer.index();
    const paths = result.files.map((file) => file.path);

    expect(result.filesIndexed).toBe(2);
    expect([...paths].sort()).toEqual(['README.md', 'src/math.ts']);
    expect(result.chunksCreated).toBeGreaterThanOrEqual(2);
    expect(paths.some((file) => file.includes('node_modules') || file.includes('.env') || file.includes('empty'))).toBe(false);

    const meta = await readIndexMeta(indexPath);
    expect(meta?.repository).toBe('repo');
    expect(meta?.embeddingModel).toBe('local-hash-384');

    const { chunks } = await retrieveChunks('Where is the add function defined?', indexPath, 3);
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.some((chunk) => chunk.path === 'src/math.ts')).toBe(true);
  });

  it('reports a short error when the folder is empty or missing', async () => {
    const temp = await makeTempDir();
    const indexer = new IndexerAgent({
      rootDir: temp,
      indexPath: path.join(temp, 'index', 'vectra'),
      logger: quietLogger,
    });
    await expect(indexer.index()).rejects.toThrow('No readable text files were found');

    const missing = new IndexerAgent({
      rootDir: path.join(temp, 'does-not-exist'),
      indexPath: path.join(temp, 'index', 'vectra'),
      logger: quietLogger,
    });
    const error = await missing.index().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('Cannot read repository folder');
    expect((error as Error).message).not.toContain('ENOENT');
  });
});

describe('agent errors', () => {
  it('gives NO_INDEX from MentorAgent and ScaffolderAgent when no index exists', async () => {
    const temp = await makeTempDir();
    const indexPath = path.join(temp, 'missing', 'vectra');
    const options = {
      indexPath,
      logger: quietLogger,
      ollamaHost: 'http://127.0.0.1:9',
      openaiApiKey: '',
      timeoutMs: 2000,
    };

    const mentorError = await new MentorAgent(options)
      .ask('How does add work?')
      .catch((caught: unknown) => caught);
    expect(mentorError).toBeInstanceOf(AgentError);
    expect((mentorError as AgentError).code).toBe('NO_INDEX');

    const scaffoldError = await new ScaffolderAgent(options)
      .scaffold('Add a search helper')
      .catch((caught: unknown) => caught);
    expect(scaffoldError).toBeInstanceOf(AgentError);
    expect((scaffoldError as AgentError).code).toBe('NO_INDEX');
  });

  it('rejects empty mentor and scaffold input', async () => {
    await expect(new MentorAgent({ logger: quietLogger }).ask('   ')).rejects.toThrow(
      'Please provide a question for CodeTwin.',
    );
    await expect(new ScaffolderAgent({ logger: quietLogger }).scaffold('   ')).rejects.toThrow(
      'Please describe the feature you want to add.',
    );
  });
});

describe('LLM providers', () => {
  it('aborts a stalled Ollama request at the timeout and closes the connection', async () => {
    let stalledClosed = false;
    const url = await startOllamaStub('', {
      stallChat: true,
      onStalledClose: () => {
        stalledClosed = true;
      },
    });

    const startedAt = Date.now();
    const error = await chatWithFallback([{ role: 'user', content: 'How does add work?' }], {
      provider: 'ollama',
      ollamaHost: url,
      openaiApiKey: '',
      timeoutMs: 300,
    }).catch((caught: unknown) => caught);
    const elapsed = Date.now() - startedAt;

    expect(error).toBeInstanceOf(AgentError);
    expect((error as AgentError).code).toBe('PROVIDER_ERROR');
    expect((error as AgentError).message).toContain('timed out');
    expect(elapsed).toBeLessThan(2500);

    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(stalledClosed).toBe(true);
  });

  it('answers with Ollama and appends sources when the model omits citations', async () => {
    const indexPath = await createIndexedRepo();
    const url = await startOllamaStub('The add function returns the sum of two numbers.');

    const result = await new MentorAgent({
      indexPath,
      provider: 'ollama',
      ollamaHost: url,
      openaiApiKey: '',
      timeoutMs: 5000,
      topK: 3,
      logger: quietLogger,
    }).ask('How does add work?');

    expect(result.provider).toBe('ollama');
    expect(result.citations.some((citation) => citation.path === 'src/math.ts')).toBe(true);
    expect(result.answer).toContain('The add function returns the sum of two numbers.');
    expect(result.answer).toContain('Sources');
    expect(result.answer).toMatch(/src\/math\.ts:\d+-\d+/);
  });

  it('falls back to OpenAI when Ollama is unreachable', async () => {
    const openaiUrl = await startServer(async (request, response) => {
      if (request.method === 'POST' && request.url === '/v1/chat/completions') {
        const raw = await readBody(request);
        const body = JSON.parse(raw) as { model?: string };
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            id: 'chatcmpl-test',
            object: 'chat.completion',
            created: 0,
            model: body.model ?? 'gpt-4o-mini',
            choices: [{ index: 0, message: { role: 'assistant', content: 'OpenAI answer.' }, finish_reason: 'stop' }],
          }),
        );
        return;
      }
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'not found' } }));
    });
    const closedUrl = await getClosedUrl();

    const outcome = await chatWithFallback([{ role: 'user', content: 'Hello' }], {
      provider: 'auto',
      ollamaHost: closedUrl,
      openaiApiKey: 'test-key',
      openaiBaseUrl: `${openaiUrl}/v1`,
      openaiModel: 'gpt-test',
      timeoutMs: 4000,
    });

    expect(outcome).toEqual({ content: 'OpenAI answer.', provider: 'openai', model: 'gpt-test' });
  });
});

describe('scaffolder model output checks', () => {
  const invalidCases: Array<[string, string, string]> = [
    [
      'unsafe path',
      JSON.stringify({
        summary: 'Bad path',
        files: [{ path: '../outside.ts', action: 'create', code: 'export const x = 1;\n' }],
      }),
      'unsafe file path',
    ],
    [
      'real secret',
      JSON.stringify({
        summary: 'Bad secret',
        files: [{ path: 'src/leak.ts', action: 'create', code: 'export const key = "AKIAABCDEFGHIJKLMNOP";\n' }],
      }),
      'real secret',
    ],
    ['invalid JSON', 'not-json', 'did not return scaffold JSON'],
  ];

  it.each(invalidCases)('rejects %s with INVALID_MODEL_OUTPUT', async (_label, content, expectedMessage) => {
    const indexPath = await createIndexedRepo();
    const url = await startOllamaStub(content);

    const agent = new ScaffolderAgent({
      indexPath,
      provider: 'ollama',
      ollamaHost: url,
      openaiApiKey: '',
      timeoutMs: 5000,
      logger: quietLogger,
    });
    const error = await agent.scaffold('Add a helper').catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AgentError);
    expect((error as AgentError).code).toBe('INVALID_MODEL_OUTPUT');
    expect((error as AgentError).message).toContain(expectedMessage);
  });
});

describe('mock data', () => {
  it('provides complete responses for all three commands', () => {
    const index = createMockIndexResponse('.');
    expect(index).toMatchObject({ mode: 'mock', repository: 'repository', filesIndexed: 8, chunksCreated: 48 });

    const mentor = createMockMentorResponse();
    expect(mentor).toMatchObject({ mode: 'mock', repository: 'acme/notes-service', question: DEFAULT_MOCK_QUESTION });
    expect(mentor.steps).toHaveLength(4);
    expect(mentor.sources).toHaveLength(4);

    const scaffold = createMockScaffoldResponse(DEFAULT_MOCK_FEATURE);
    expect(scaffold).toMatchObject({
      mode: 'mock',
      feature: DEFAULT_MOCK_FEATURE,
      branch: 'codetwin/mock-add-a-search-method-to-notestore',
    });
    expect(scaffold.files.map((file) => file.path)).toEqual(['src/notes.ts', 'tests/notes.test.ts']);
    expect(scaffold.gitCommands).toHaveLength(4);
  });
});

describe('CLI', () => {
  it('runs index, ask, and scaffold in mock JSON mode', async () => {
    const [indexRun, askRun, scaffoldRun] = await Promise.all([
      runCli(projectRoot, ['index', '--mock', '--json']),
      runCli(projectRoot, ['ask', '--mock', '--json']),
      runCli(projectRoot, ['scaffold', '--mock', '--json']),
    ]);

    expect(JSON.parse(indexRun.stdout)).toMatchObject({ mode: 'mock', filesIndexed: 8, chunksCreated: 48 });
    expect(JSON.parse(askRun.stdout)).toMatchObject({ mode: 'mock', question: DEFAULT_MOCK_QUESTION });
    expect(JSON.parse(scaffoldRun.stdout)).toMatchObject({
      mode: 'mock',
      branch: 'codetwin/mock-add-a-search-method-to-notestore',
    });
  }, 20_000);

  it('falls back to mock JSON when the index and provider are missing', async () => {
    const cwd = await makeTempDir();
    const closedUrl = await getClosedUrl();
    const result = await runCli(cwd, ['ask', 'How does add work?', '--json'], {
      OLLAMA_HOST: closedUrl,
      OPENAI_API_KEY: '',
      CODETWIN_LLM: 'auto',
    });

    expect(JSON.parse(result.stdout)).toMatchObject({ mode: 'mock', question: 'How does add work?' });
    expect(result.stderr).toContain('Real mode is not available');
  }, 20_000);

  it('exits 1 for invalid scaffold output instead of showing mock data', async () => {
    const cwd = await createCliFixture();
    const url = await startOllamaStub(
      JSON.stringify({
        summary: 'Bad change',
        files: [{ path: '../evil.ts', action: 'create', code: 'export const x = 1;\n' }],
      }),
    );

    const failure = await runCli(cwd, ['scaffold', 'Add a helper', '--json'], {
      OLLAMA_HOST: url,
      OPENAI_API_KEY: '',
      CODETWIN_LLM: 'ollama',
    }).then(
      () => null,
      (caught: unknown) => caught as { code?: number; stdout?: string; stderr?: string },
    );

    expect(failure).not.toBeNull();
    expect(failure?.code).toBe(1);
    expect(failure?.stdout ?? '').toBe('');
    expect(failure?.stderr ?? '').toContain('unsafe file path');
    expect(failure?.stderr ?? '').not.toContain('"mode": "mock"');
  }, 30_000);
});
