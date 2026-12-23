import fs from 'node:fs/promises';
import path from 'node:path';
import { glob } from 'glob';
import { LocalIndex } from 'vectra';
import { formatError, logger as defaultLogger, type Logger } from '../utils/logger.js';

/** Local, deterministic embedding size. No embedding server or API key is needed. */
export const EMBEDDING_DIMENSIONS = 384;
export const EMBEDDING_MODEL = 'local-hash-384';

/** Metadata Vectra stores for every indexed chunk. All values are JSON primitives. */
export type ChunkMetadata = {
  path: string;
  startLine: number;
  endLine: number;
  language: string;
  symbol: string;
  chunkIndex: number;
  text: string;
};

export interface IndexedFileInfo {
  path: string;
  language: string;
  chunks: number;
}

export interface IndexMeta {
  version: 1;
  repository: string;
  rootDir: string;
  indexedAt: string;
  filesIndexed: number;
  chunksCreated: number;
  embeddingModel: string;
  embeddingDimensions: number;
  files: IndexedFileInfo[];
}

export interface IndexResult extends IndexMeta {
  indexPath: string;
  skippedFiles: number;
  durationMs: number;
}

export interface IndexerOptions {
  /** Folder to index. Defaults to the current working directory. */
  rootDir?: string;
  /** Vectra index folder. Defaults to <cwd>/.codetwin/vectra. */
  indexPath?: string;
  /** Files larger than this are skipped. Defaults to 512 KiB. */
  maxFileBytes?: number;
  logger?: Logger;
}

export interface TextChunk {
  text: string;
  startLine: number;
  endLine: number;
  symbol: string;
  chunkIndex: number;
}

interface IndexedChunk extends TextChunk {
  path: string;
  language: string;
}

interface LineRange {
  start: number;
  end: number;
}

const DEFAULT_MAX_FILE_BYTES = 512 * 1024;
const MAX_CHUNK_LINES = 70;
const MAX_CHUNK_CHARS = 2800;
const CHUNK_OVERLAP_LINES = 8;

const TEXT_EXTENSIONS = new Set([
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs',
  '.json', '.jsonc', '.md', '.mdx', '.txt', '.rst',
  '.py', '.rb', '.go', '.rs', '.java', '.kt', '.kts', '.cs', '.fs',
  '.c', '.h', '.cc', '.cpp', '.cxx', '.hpp', '.swift', '.php', '.scala',
  '.sh', '.bash', '.zsh', '.ps1', '.sql', '.graphql', '.gql', '.proto',
  '.yml', '.yaml', '.toml', '.xml', '.html', '.htm', '.css', '.scss',
  '.sass', '.less', '.vue', '.svelte', '.ini', '.cfg', '.conf',
]);

const SPECIAL_FILENAMES = new Set([
  'dockerfile', 'makefile', 'procfile', 'gemfile', 'rakefile',
  'justfile', 'readme', 'license', 'changelog', 'contributing',
]);

const IGNORE_PATTERNS = [
  '**/node_modules/**',
  '**/dist/**',
  '**/build/**',
  '**/out/**',
  '**/coverage/**',
  '**/.git/**',
  '**/.next/**',
  '**/.nuxt/**',
  '**/.turbo/**',
  '**/.cache/**',
  '**/.venv/**',
  '**/venv/**',
  '**/vendor/**',
  '**/target/**',
  '**/Pods/**',
  '**/__pycache__/**',
  '**/.vectra/**',
  '**/.chroma/**',
  '**/.ollama/**',
  '**/.codetwin/**',
  '**/*.min.js',
  '**/*.min.css',
  '**/*.map',
  '**/*.lock',
  '**/package-lock.json',
  '**/pnpm-lock.yaml',
  '**/yarn.lock',
  '**/bun.lockb',
  '**/bun.lock',
  '**/*.log',
  '**/*.snap',
  '**/.env',
  '**/.env.*',
];

const SKIP_SEGMENTS = new Set([
  '.git', 'node_modules', 'dist', 'build', 'out', 'coverage',
  '.next', '.nuxt', '.turbo', '.cache', '.venv', 'venv', 'vendor',
  'target', 'pods', '__pycache__', '.vectra', '.chroma', '.ollama', '.codetwin',
]);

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

const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  '.ts': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.tsx': 'tsx',
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.jsx': 'jsx',
  '.json': 'json',
  '.jsonc': 'json',
  '.md': 'markdown',
  '.mdx': 'markdown',
  '.txt': 'text',
  '.rst': 'text',
  '.py': 'python',
  '.rb': 'ruby',
  '.go': 'go',
  '.rs': 'rust',
  '.java': 'java',
  '.kt': 'kotlin',
  '.kts': 'kotlin',
  '.cs': 'csharp',
  '.fs': 'fsharp',
  '.c': 'c',
  '.h': 'c',
  '.cc': 'cpp',
  '.cpp': 'cpp',
  '.cxx': 'cpp',
  '.hpp': 'cpp',
  '.swift': 'swift',
  '.php': 'php',
  '.scala': 'scala',
  '.sh': 'bash',
  '.bash': 'bash',
  '.zsh': 'bash',
  '.ps1': 'powershell',
  '.sql': 'sql',
  '.graphql': 'graphql',
  '.gql': 'graphql',
  '.proto': 'proto',
  '.yml': 'yaml',
  '.yaml': 'yaml',
  '.toml': 'toml',
  '.xml': 'xml',
  '.html': 'html',
  '.htm': 'html',
  '.css': 'css',
  '.scss': 'css',
  '.sass': 'css',
  '.less': 'css',
  '.vue': 'vue',
  '.svelte': 'svelte',
  '.ini': 'ini',
  '.cfg': 'ini',
  '.conf': 'ini',
};

/** Default Vectra folder: <cwd>/.codetwin/vectra. */
export function defaultIndexPath(baseDir: string = process.cwd()): string {
  return path.join(path.resolve(baseDir), '.codetwin', 'vectra');
}

/** Metadata lives next to the Vectra folder so deleting the index cannot orphan it. */
export function indexMetaPath(indexPath: string): string {
  return path.join(path.dirname(path.resolve(indexPath)), 'index-meta.json');
}

function isIndexMeta(value: unknown): value is IndexMeta {
  if (value === null || typeof value !== 'object') return false;
  const meta = value as Partial<IndexMeta>;
  return (
    meta.version === 1 &&
    typeof meta.repository === 'string' &&
    typeof meta.rootDir === 'string' &&
    typeof meta.indexedAt === 'string' &&
    typeof meta.embeddingModel === 'string' &&
    typeof meta.embeddingDimensions === 'number' &&
    Array.isArray(meta.files)
  );
}

/** Read the metadata file written by the indexer. Returns null when missing or invalid. */
export async function readIndexMeta(indexPath: string): Promise<IndexMeta | null> {
  try {
    const raw = await fs.readFile(indexMetaPath(indexPath), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    return isIndexMeta(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function normalizeRelativePath(value: string): string {
  return value.replace(/\\/g, '/').replace(/^\.\//, '');
}

function isSensitivePath(relativePath: string): boolean {
  const segments = relativePath.split('/').filter(Boolean);
  if (segments.length === 0) return true;

  const lower = segments.map((segment) => segment.toLowerCase());
  if (lower.some((segment) => SENSITIVE_DIRECTORIES.has(segment))) return true;

  const base = lower[lower.length - 1] ?? '';
  if (base.startsWith('.env')) return true;
  if (SENSITIVE_BASENAMES.has(base)) return true;
  if (/^(secrets?|credentials?)(\.[a-z0-9]+)?$/i.test(base)) return true;
  if (/^service[-_]?account.*\.json$/i.test(base)) return true;

  const extension = path.posix.extname(base);
  return SENSITIVE_EXTENSIONS.has(extension);
}

function isNoisePath(relativePath: string): boolean {
  const segments = relativePath.split('/').filter(Boolean);
  return segments.some((segment) => SKIP_SEGMENTS.has(segment.toLowerCase()));
}

function isTextFile(relativePath: string): boolean {
  const base = path.posix.basename(relativePath).toLowerCase();
  if (SPECIAL_FILENAMES.has(base)) return true;
  const extension = path.posix.extname(base);
  return TEXT_EXTENSIONS.has(extension);
}

/** Map a file path to a short language name used in metadata. */
export function languageForPath(relativePath: string): string {
  const base = path.posix.basename(relativePath).toLowerCase();
  if (base === 'dockerfile') return 'dockerfile';
  if (base === 'makefile') return 'makefile';
  const extension = path.posix.extname(base);
  return LANGUAGE_BY_EXTENSION[extension] ?? 'text';
}

function isProbablyBinary(buffer: Buffer): boolean {
  const limit = Math.min(buffer.length, 8192);
  for (let index = 0; index < limit; index += 1) {
    if (buffer[index] === 0) return true;
  }
  return false;
}

const MARKDOWN_HEADING_PATTERN = /^#{1,6}\s+(.+?)\s*#*\s*$/;
const SYMBOL_PATTERNS: RegExp[] = [
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?(?:declare\s+)?(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/,
  /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/,
  /^\s*class\s+([A-Za-z_]\w*)/,
  /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/,
  /^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/,
  /^\s*(?:public|private|protected)?\s*(?:static\s+)?(?:final\s+)?(?:async\s+)?(?:fun\s+)?(?:function\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::[^{]+)?\{\s*$/,
];

const METHOD_KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'else', 'do', 'try']);

function detectSymbol(lines: string[], start: number, end: number, language: string): string {
  for (let index = start; index < end; index += 1) {
    const line = lines[index] ?? '';
    if (language === 'markdown') {
      const heading = MARKDOWN_HEADING_PATTERN.exec(line.trim());
      if (heading?.[1]) return heading[1].trim();
      continue;
    }
    for (const pattern of SYMBOL_PATTERNS) {
      const match = pattern.exec(line);
      const name = match?.[1];
      if (name && !METHOD_KEYWORDS.has(name)) return name;
    }
  }
  return '';
}

function splitMarkdownSections(lines: string[]): LineRange[] {
  const sections: LineRange[] = [];
  let start = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (index > start && /^#{1,4}\s+\S/.test(line)) {
      sections.push({ start, end: index });
      start = index;
    }
  }
  if (start < lines.length) sections.push({ start, end: lines.length });
  return sections.length > 0 ? sections : [{ start: 0, end: lines.length }];
}

/**
 * Split a file into line-bounded chunks with a small overlap.
 * Markdown is split by headings first. Chunks try to end on blank lines or
 * closing braces so a function or paragraph stays together when possible.
 */
export function chunkText(content: string, relativePath: string): TextChunk[] {
  const language = languageForPath(relativePath);
  const lines = content.replace(/\r\n?/g, '\n').split('\n');
  while (lines.length > 0 && (lines[lines.length - 1] ?? '').trim() === '') {
    lines.pop();
  }
  if (lines.length === 0) return [];

  const sections = language === 'markdown' ? splitMarkdownSections(lines) : [{ start: 0, end: lines.length }];
  const chunks: TextChunk[] = [];

  for (const section of sections) {
    let start = section.start;
    while (start < section.end) {
      let end = start;
      let characters = 0;

      while (end < section.end) {
        const line = lines[end] ?? '';
        const nextCharacters = characters + line.length + 1;
        if (end > start && (end - start >= MAX_CHUNK_LINES || nextCharacters > MAX_CHUNK_CHARS)) break;
        characters = nextCharacters;
        end += 1;
      }

      if (end < section.end) {
        const minimumBreak = start + Math.max(3, Math.floor((end - start) * 0.65));
        for (let candidate = end - 1; candidate >= minimumBreak; candidate -= 1) {
          const line = lines[candidate] ?? '';
          if (
            line.trim() === '' ||
            /[{};]\s*$/.test(line) ||
            MARKDOWN_HEADING_PATTERN.test(line.trim())
          ) {
            end = candidate + 1;
            break;
          }
        }
      }

      const text = lines.slice(start, end).join('\n').trim();
      if (text !== '') {
        chunks.push({
          text,
          startLine: start + 1,
          endLine: end,
          symbol: detectSymbol(lines, start, end, language),
          chunkIndex: chunks.length,
        });
      }

      if (end >= section.end) break;
      const nextStart = end - CHUNK_OVERLAP_LINES;
      start = nextStart > start ? nextStart : end;
    }
  }

  return chunks;
}

function hashFeature(value: string): number {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function addFeature(vector: number[], feature: string, weight: number): void {
  const hash = hashFeature(feature);
  const index = hash % vector.length;
  const sign = (Math.floor(hash / vector.length) & 1) === 0 ? 1 : -1;
  vector[index] = (vector[index] ?? 0) + sign * weight;
}

/**
 * Deterministic local text embedding using feature hashing.
 * It needs no server and no API key. The same text always produces the same
 * normalized vector, so indexing and querying always agree.
 */
export function embedText(text: string, dimensions: number = EMBEDDING_DIMENSIONS): number[] {
  const size = Number.isInteger(dimensions) && dimensions > 0 ? dimensions : EMBEDDING_DIMENSIONS;
  const vector = new Array<number>(size).fill(0);
  const tokens = text.toLowerCase().match(/[a-z0-9_]+/g) ?? [];

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] ?? '';
    if (token === '') continue;
    addFeature(vector, token, 1);
    if (index > 0) {
      const previous = tokens[index - 1] ?? '';
      addFeature(vector, `${previous}_${token}`, 0.5);
    }
  }

  let norm = 0;
  for (const value of vector) norm += value * value;
  norm = Math.sqrt(norm);
  if (norm === 0) {
    vector[0] = 1;
    return vector;
  }
  for (let index = 0; index < size; index += 1) {
    vector[index] = (vector[index] ?? 0) / norm;
  }
  return vector;
}

/**
 * INDEXER_AGENT: scans a local repository, chunks text files, creates local
 * embeddings, and writes a Vectra index plus a small metadata file.
 */
export class IndexerAgent {
  private readonly logger: Logger;

  constructor(private readonly options: IndexerOptions = {}) {
    this.logger = options.logger ?? defaultLogger;
  }

  async index(rootDirectory?: string): Promise<IndexResult> {
    const startedAt = Date.now();
    const rootDir = path.resolve(rootDirectory ?? this.options.rootDir ?? process.cwd());
    const indexPath = path.resolve(this.options.indexPath ?? defaultIndexPath());
    const metaPath = indexMetaPath(indexPath);

    let rootStat;
    try {
      rootStat = await fs.stat(rootDir);
    } catch {
      throw new Error(`Cannot read repository folder "${rootDir}". Check that the path exists and is a folder.`);
    }
    if (!rootStat.isDirectory()) {
      throw new Error(`"${rootDir}" is not a folder. Provide a path to a local repository.`);
    }

    let matches: string[];
    try {
      matches = await glob('**/*', {
        cwd: rootDir,
        absolute: false,
        dot: false,
        follow: false,
        nodir: true,
        ignore: IGNORE_PATTERNS,
      });
    } catch (error) {
      throw new Error(`Could not scan "${rootDir}": ${formatError(error)}`);
    }

    const candidates = [
      ...new Set(
        matches
          .map((match) => normalizeRelativePath(match))
          .filter((relativePath) => relativePath !== '')
          .filter((relativePath) => !isNoisePath(relativePath))
          .filter((relativePath) => !isSensitivePath(relativePath))
          .filter((relativePath) => isTextFile(relativePath)),
      ),
    ].sort((left, right) => left.localeCompare(right));

    const maxFileBytes = Math.max(1024, this.options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES);
    const chunks: IndexedChunk[] = [];
    const files: IndexedFileInfo[] = [];
    let skippedFiles = 0;

    for (const relativePath of candidates) {
      const absolutePath = path.resolve(rootDir, relativePath);
      if (absolutePath !== rootDir && !absolutePath.startsWith(rootDir + path.sep)) {
        skippedFiles += 1;
        continue;
      }

      let buffer: Buffer;
      try {
        const stat = await fs.lstat(absolutePath);
        if (stat.isSymbolicLink() || !stat.isFile() || stat.size === 0 || stat.size > maxFileBytes) {
          skippedFiles += 1;
          continue;
        }
        buffer = await fs.readFile(absolutePath);
      } catch (error) {
        skippedFiles += 1;
        this.logger.debug(`Skipped ${relativePath}: ${formatError(error)}`);
        continue;
      }

      if (isProbablyBinary(buffer)) {
        skippedFiles += 1;
        continue;
      }

      const content = buffer.toString('utf8');
      const language = languageForPath(relativePath);
      const fileChunks = chunkText(content, relativePath);
      if (fileChunks.length === 0) {
        skippedFiles += 1;
        continue;
      }

      for (const chunk of fileChunks) {
        chunks.push({ ...chunk, path: relativePath, language });
      }
      files.push({ path: relativePath, language, chunks: fileChunks.length });
    }

    if (chunks.length === 0) {
      throw new Error(
        `No readable text files were found in "${rootDir}". Check that the folder contains source or docs files and is not empty.`,
      );
    }

    const now = new Date().toISOString();
    const meta: IndexMeta = {
      version: 1,
      repository: path.basename(rootDir) || 'repository',
      rootDir,
      indexedAt: now,
      filesIndexed: files.length,
      chunksCreated: chunks.length,
      embeddingModel: EMBEDDING_MODEL,
      embeddingDimensions: EMBEDDING_DIMENSIONS,
      files,
    };

    try {
      const index = new LocalIndex<ChunkMetadata>(indexPath);
      await index.createIndex({ version: 1, deleteIfExists: true });
      const items = chunks.map((chunk) => ({
        id: `${chunk.path}:${chunk.startLine}-${chunk.endLine}:${chunk.chunkIndex}`,
        vector: embedText(
          `File: ${chunk.path}\nLanguage: ${chunk.language}\nSymbol: ${chunk.symbol}\n\n${chunk.text}`,
          EMBEDDING_DIMENSIONS,
        ),
        metadata: {
          path: chunk.path,
          startLine: chunk.startLine,
          endLine: chunk.endLine,
          language: chunk.language,
          symbol: chunk.symbol,
          chunkIndex: chunk.chunkIndex,
          text: chunk.text,
        } satisfies ChunkMetadata,
      }));
      await index.batchInsertItems(items);
      await fs.writeFile(metaPath, `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
    } catch (error) {
      throw new Error(`Could not save the vector index at "${indexPath}": ${formatError(error)}`);
    }

    const result: IndexResult = {
      ...meta,
      indexPath,
      skippedFiles,
      durationMs: Date.now() - startedAt,
    };
    this.logger.debug(
      `Indexed ${result.filesIndexed} files into ${result.chunksCreated} chunks at ${indexPath} in ${result.durationMs} ms.`,
    );
    return result;
  }
}
