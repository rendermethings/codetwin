import {
  AgentError,
  chatWithFallback,
  formatContext,
  retrieveChunks,
  type ChatMessage,
  type LlmSettings,
  type RetrievedChunk,
} from './mentor.js';
import { defaultIndexPath } from './indexer.js';
import { formatError, logger as defaultLogger, type Logger } from '../utils/logger.js';

export interface ScaffoldOptions extends LlmSettings {
  /** Vectra index folder. Defaults to <cwd>/.codetwin/vectra. */
  indexPath?: string;
  /** Number of context chunks to retrieve. Defaults to 6. */
  topK?: number;
  logger?: Logger;
}

export interface ScaffoldFile {
  path: string;
  action: 'create' | 'modify';
  language: string;
  description: string;
  code: string;
}

export interface GitCommand {
  label: string;
  command: string;
}

export interface ScaffoldResult {
  feature: string;
  branch: string;
  summary: string;
  files: ScaffoldFile[];
  gitCommands: GitCommand[];
  notes: string[];
  sources: RetrievedChunk[];
  provider: 'ollama' | 'openai';
  model: string;
}

const MAX_FILES = 6;
const MAX_CODE_CHARS = 60_000;
const MAX_PATH_PREVIEW = 80;

const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  '.ts': 'typescript',
  '.tsx': 'tsx',
  '.js': 'javascript',
  '.jsx': 'jsx',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.json': 'json',
  '.md': 'markdown',
  '.py': 'python',
  '.rb': 'ruby',
  '.go': 'go',
  '.rs': 'rust',
  '.java': 'java',
  '.kt': 'kotlin',
  '.cs': 'csharp',
  '.c': 'c',
  '.h': 'c',
  '.cpp': 'cpp',
  '.hpp': 'cpp',
  '.swift': 'swift',
  '.php': 'php',
  '.sh': 'bash',
  '.sql': 'sql',
  '.yml': 'yaml',
  '.yaml': 'yaml',
  '.toml': 'toml',
  '.html': 'html',
  '.css': 'css',
  '.vue': 'vue',
  '.svelte': 'svelte',
};

const SENSITIVE_DIRECTORIES = new Set([
  '.git', '.ssh', '.aws', '.gnupg', '.azure', '.kube', '.codetwin',
  'secrets', 'credentials',
]);

const SENSITIVE_BASENAMES = new Set([
  '.npmrc', '.netrc', '.pypirc', '.git-credentials', '.htpasswd',
  '.vault-token', '.envrc', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519',
]);

const SENSITIVE_EXTENSIONS = new Set([
  '.pem', '.key', '.p12', '.pfx', '.jks', '.keystore', '.kdbx',
  '.ppk', '.secret', '.secrets', '.crt', '.cer', '.der',
]);

const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}\b/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/,
  /\bAIza[0-9A-Za-z_-]{30,}\b/,
  /\bglpat-[A-Za-z0-9_-]{20,}\b/,
  /\bnpm_[A-Za-z0-9]{30,}\b/,
];

const SCAFFOLDER_SYSTEM_PROMPT = `You are CodeTwin's scaffolding agent. You help new contributors add a feature to an existing repository.

Return ONE JSON object only. Do not wrap it in markdown fences.
The JSON must match this shape:
{
  "summary": "one or two sentences that describe the change",
  "files": [
    {
      "path": "src/example.ts",
      "action": "create" or "modify",
      "language": "typescript",
      "description": "why this file changes",
      "code": "complete file content"
    }
  ]
}

Rules:
- Use only the repository context provided in the user message.
- Keep the change small and focused. Add or update tests when the context shows a test pattern.
- For "modify", "code" must be the complete updated file so it can safely replace the old file.
- Use relative file paths only. Never use absolute paths, "..", ".git", ".env", keys, or credential files.
- Never include real secrets, API keys, or private keys in generated code.
- Escape newlines and quotes correctly inside JSON strings.
- If the context is not enough, return {"summary":"what is missing","files":[]}.`;

function previewPath(value: string): string {
  return value.replace(/[\r\n\t]/g, ' ').slice(0, MAX_PATH_PREVIEW);
}

function isSensitivePath(parts: string[]): boolean {
  const lower = parts.map((part) => part.toLowerCase());
  if (lower.some((part) => SENSITIVE_DIRECTORIES.has(part))) return true;

  const base = lower[lower.length - 1] ?? '';
  if (base.startsWith('.env')) return true;
  if (SENSITIVE_BASENAMES.has(base)) return true;
  if (/^(secrets?|credentials?)(\.[a-z0-9]+)?$/i.test(base)) return true;
  if (/^service[-_]?account.*\.json$/i.test(base)) return true;

  const extension = base.includes('.') ? `.${base.split('.').pop() ?? ''}` : '';
  return SENSITIVE_EXTENSIONS.has(extension);
}

function normalizeSafePath(rawPath: string): string {
  if (rawPath.trim() === '') {
    throw new AgentError('The model returned a file with an empty path. No snippets were returned.', 'INVALID_MODEL_OUTPUT');
  }
  if (rawPath.includes('\0') || rawPath.includes('\\')) {
    throw new AgentError(
      `The model proposed an unsafe file path: ${previewPath(rawPath)}. No snippets were returned.`,
      'INVALID_MODEL_OUTPUT',
    );
  }

  const normalized = rawPath.trim().replace(/^\.\//, '');
  if (normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized)) {
    throw new AgentError(
      `The model proposed an absolute file path: ${previewPath(rawPath)}. No snippets were returned.`,
      'INVALID_MODEL_OUTPUT',
    );
  }

  const parts = normalized.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    throw new AgentError(
      `The model proposed an unsafe file path: ${previewPath(rawPath)}. No snippets were returned.`,
      'INVALID_MODEL_OUTPUT',
    );
  }
  if (parts.some((part) => part.toLowerCase() === '.git')) {
    throw new AgentError('The model tried to write inside .git. No snippets were returned.', 'INVALID_MODEL_OUTPUT');
  }
  if (isSensitivePath(parts)) {
    throw new AgentError(
      `The model proposed a sensitive file path: ${previewPath(rawPath)}. No snippets were returned.`,
      'INVALID_MODEL_OUTPUT',
    );
  }

  return parts.join('/');
}

function containsSecret(text: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(text));
}

function guessLanguage(relativePath: string): string {
  const base = relativePath.toLowerCase().split('/').pop() ?? '';
  if (base === 'dockerfile') return 'dockerfile';
  if (base === 'makefile') return 'makefile';
  const extension = base.includes('.') ? `.${base.split('.').pop() ?? ''}` : '';
  return LANGUAGE_BY_EXTENSION[extension] ?? 'text';
}

function slugify(value: string, maxLength = 36): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '');
  return slug === '' ? 'feature' : slug;
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function buildScaffoldPrompt(feature: string, repository: string, indexedAt: string, chunks: RetrievedChunk[]): string {
  return [
    `Repository: ${repository}`,
    `Indexed at: ${indexedAt}`,
    '',
    'Feature request:',
    feature,
    '',
    'Repository context (the only source of truth):',
    formatContext(chunks),
    '',
    'Return the JSON object for the change now. Use only the code and patterns shown above.',
  ].join('\n');
}

function normalizeScaffoldFile(entry: unknown, index: number): ScaffoldFile {
  const label = `file ${index + 1}`;
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new AgentError(`The model returned an unreadable ${label}. No snippets were returned.`, 'INVALID_MODEL_OUTPUT');
  }

  const record = entry as Record<string, unknown>;
  const rawPath = typeof record.path === 'string' ? record.path : '';
  const safePath = normalizeSafePath(rawPath);

  const actionValue = typeof record.action === 'string' ? record.action.trim().toLowerCase() : '';
  if (actionValue !== 'create' && actionValue !== 'modify') {
    throw new AgentError(
      `The model returned an invalid action for ${safePath}. Use "create" or "modify". No snippets were returned.`,
      'INVALID_MODEL_OUTPUT',
    );
  }

  const code = typeof record.code === 'string' ? record.code : '';
  if (code.trim() === '') {
    throw new AgentError(`The model returned empty code for ${safePath}. No snippets were returned.`, 'INVALID_MODEL_OUTPUT');
  }
  if (code.length > MAX_CODE_CHARS) {
    throw new AgentError(
      `The generated code for ${safePath} is too large to display safely. No snippets were returned.`,
      'INVALID_MODEL_OUTPUT',
    );
  }
  if (containsSecret(code)) {
    throw new AgentError(
      `The generated code for ${safePath} looks like it contains a real secret. No snippets were returned.`,
      'INVALID_MODEL_OUTPUT',
    );
  }

  const language =
    typeof record.language === 'string' && record.language.trim() !== ''
      ? record.language.trim().toLowerCase()
      : guessLanguage(safePath);
  const description =
    typeof record.description === 'string' && record.description.trim() !== ''
      ? record.description.trim()
      : actionValue === 'create'
        ? 'New file'
        : 'Updated file';

  return { path: safePath, action: actionValue, language, description, code };
}

function parseScaffoldJson(raw: string): { summary: string; files: ScaffoldFile[] } {
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)```$/i.exec(trimmed);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');

  if (start === -1 || end <= start) {
    throw new AgentError(
      'The model did not return scaffold JSON. Try again with a smaller feature, or use --mock.',
      'INVALID_MODEL_OUTPUT',
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate.slice(start, end + 1));
  } catch (error) {
    throw new AgentError(
      `The model returned invalid JSON for the scaffold (${formatError(error)}). Try again or use --mock.`,
      'INVALID_MODEL_OUTPUT',
    );
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AgentError('The model returned scaffold data in the wrong shape. Try again or use --mock.', 'INVALID_MODEL_OUTPUT');
  }

  const record = parsed as Record<string, unknown>;
  const summary =
    typeof record.summary === 'string' && record.summary.trim() !== ''
      ? record.summary.trim()
      : 'Proposed a code change for the requested feature.';

  if (!Array.isArray(record.files)) {
    throw new AgentError('The model did not return a files list. Try again or use --mock.', 'INVALID_MODEL_OUTPUT');
  }
  if (record.files.length > MAX_FILES) {
    throw new AgentError(
      `The model proposed ${record.files.length} files, but CodeTwin shows at most ${MAX_FILES} per scaffold. Ask for a smaller feature or use --mock.`,
      'INVALID_MODEL_OUTPUT',
    );
  }

  const files = record.files.map((entry, index) => normalizeScaffoldFile(entry, index));
  if (files.length === 0) {
    throw new AgentError(`The model did not return any code snippets. ${summary}`, 'INVALID_MODEL_OUTPUT');
  }

  const seen = new Set<string>();
  for (const file of files) {
    if (seen.has(file.path)) {
      throw new AgentError(`The model listed ${file.path} more than once. No snippets were returned.`, 'INVALID_MODEL_OUTPUT');
    }
    seen.add(file.path);
  }

  return { summary, files };
}

function buildGitCommands(branch: string, files: ScaffoldFile[], feature: string): GitCommand[] {
  const paths = files.map((file) => shellQuote(file.path)).join(' ');
  const rawMessage = `feat: ${feature.replace(/\s+/g, ' ').trim().slice(0, 64)}`;

  return [
    { label: 'Create a feature branch', command: `git checkout -b ${shellQuote(branch)}` },
    { label: 'Stage the generated files', command: `git add ${paths}` },
    { label: 'Commit the change', command: `git commit -m ${shellQuote(rawMessage)}` },
  ];
}

/**
 * SCAFFOLDER_AGENT: retrieves relevant code, asks the LLM for a JSON feature
 * proposal, checks every snippet, and returns copy-ready files plus git commands.
 * It never writes to the repository and never runs Git commands.
 */
export class ScaffolderAgent {
  private readonly logger: Logger;

  constructor(private readonly options: ScaffoldOptions = {}) {
    this.logger = options.logger ?? defaultLogger;
  }

  async scaffold(feature: string): Promise<ScaffoldResult> {
    const cleanFeature = feature.replace(/\s+/g, ' ').trim();
    if (cleanFeature === '') {
      throw new AgentError('Please describe the feature you want to add.', 'INVALID_INPUT');
    }

    try {
      const indexPath = this.options.indexPath ?? defaultIndexPath();
      const { meta, chunks } = await retrieveChunks(cleanFeature, indexPath, this.options.topK ?? 6);
      const messages: ChatMessage[] = [
        { role: 'system', content: SCAFFOLDER_SYSTEM_PROMPT },
        { role: 'user', content: buildScaffoldPrompt(cleanFeature, meta.repository, meta.indexedAt, chunks) },
      ];
      const outcome = await chatWithFallback(messages, this.options);
      const { summary, files } = parseScaffoldJson(outcome.content);

      const branch = `codetwin/${slugify(cleanFeature)}`;
      const gitCommands = buildGitCommands(branch, files, cleanFeature);
      const notes = [
        'Snippets and Git commands are suggestions only. CodeTwin did not modify your repository or run any Git command.',
        'Review each snippet, write the files to disk, then run the Git commands from the repository root.',
      ];

      const result: ScaffoldResult = {
        feature: cleanFeature,
        branch,
        summary,
        files,
        gitCommands,
        notes,
        sources: chunks,
        provider: outcome.provider,
        model: outcome.model,
      };
      this.logger.debug(
        `Scaffolder proposed ${files.length} file(s) with ${outcome.provider}:${outcome.model}.`,
      );
      return result;
    } catch (error) {
      if (error instanceof AgentError) throw error;
      throw new AgentError(`Could not scaffold the feature: ${formatError(error)}`, 'UNKNOWN');
    }
  }
}
