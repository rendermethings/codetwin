#!/usr/bin/env node
import path from 'node:path';
import { Command } from 'commander';
import { IndexerAgent, type IndexResult } from './agents/indexer.js';
import { AgentError, MentorAgent, type MentorResult } from './agents/mentor.js';
import { ScaffolderAgent, type ScaffoldResult } from './agents/scaffolder.js';
import { Logger, formatError, logger } from './utils/logger.js';
import {
  DEFAULT_MOCK_FEATURE,
  DEFAULT_MOCK_QUESTION,
  createMockIndexResponse,
  createMockMentorResponse,
  createMockScaffoldResponse,
  type MockIndexResponse,
  type MockMentorResponse,
  type MockScaffoldResponse,
} from './utils/mockData.js';

const VERSION = '1.0.0';
const MAX_INDEX_FILES_SHOWN = 25;
const stderrLogger = new Logger({ stream: process.stderr });

interface OutputOptions {
  mock?: boolean;
  json?: boolean;
}

interface ScaffoldView {
  usedMock: boolean;
  title?: string;
  feature: string;
  branch: string;
  summary: string;
  confidence?: number;
  modelLabel?: string;
  files: Array<{
    path: string;
    action: 'create' | 'modify';
    language: string;
    description: string;
    code: string;
  }>;
  gitCommands: Array<{ label: string; command: string }>;
  notes: string[];
  sources?: Array<{ path: string; startLine: number; endLine: number; symbol: string }>;
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function displayPath(value: string): string {
  const relative = path.relative(process.cwd(), value);
  if (relative === '') return '.';
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return value;
  }
  return relative;
}

function isMockIndexResponse(value: IndexResult | MockIndexResponse): value is MockIndexResponse {
  return 'mode' in value && value.mode === 'mock';
}

function isMockMentorResponse(value: MentorResult | MockMentorResponse): value is MockMentorResponse {
  return 'mode' in value && value.mode === 'mock';
}

function isMockScaffoldResponse(value: ScaffoldResult | MockScaffoldResponse): value is MockScaffoldResponse {
  return 'mode' in value && value.mode === 'mock';
}

function printIndexedFiles(files: ReadonlyArray<{ path: string; language: string; chunks: number }>): void {
  const visible = files.slice(0, MAX_INDEX_FILES_SHOWN);
  for (const file of visible) {
    const chunkLabel = file.chunks === 1 ? 'chunk' : 'chunks';
    logger.item(file.path, `${file.language} · ${file.chunks} ${chunkLabel}`);
  }
  if (files.length > visible.length) {
    logger.info(`... and ${files.length - visible.length} more files.`);
  }
}

function printIndexResult(result: IndexResult | MockIndexResponse): void {
  if (isMockIndexResponse(result)) {
    logger.title('CodeTwin · Index (mock)');
    logger.item('Mode', 'mock (hardcoded example; no files were read or written)');
    logger.item('Repository', result.repository);
    logger.item('Source', result.sourcePath);
    logger.item('Files indexed', String(result.filesIndexed));
    logger.item('Chunks created', String(result.chunksCreated));
    logger.item('Vector store', result.vectorStore);
    logger.item('Embedding model', result.embeddingModel);
    logger.title('Example files');
    printIndexedFiles(result.files);
    logger.blank();
    logger.raw('Run "codetwin index <path>" without --mock to index your own repository.');
    return;
  }

  logger.title('CodeTwin · Index');
  logger.item('Repository', result.repository);
  logger.item('Source', displayPath(result.rootDir));
  logger.item('Files indexed', String(result.filesIndexed));
  logger.item('Chunks created', String(result.chunksCreated));
  logger.item('Vector store', `Vectra at ${displayPath(result.indexPath)}`);
  logger.item('Embedding model', `${result.embeddingModel} (${result.embeddingDimensions} dimensions)`);
  logger.item('Time', `${result.durationMs} ms`);
  if (result.skippedFiles > 0) {
    logger.item('Skipped files', String(result.skippedFiles));
  }
  logger.title('Indexed files');
  printIndexedFiles(result.files);
  logger.blank();
  logger.raw('Next: run "codetwin ask <question>" to explore this repository.');
}

function printMentorResult(result: MentorResult | MockMentorResponse): void {
  if (isMockMentorResponse(result)) {
    logger.title('CodeTwin · Mentor (mock)');
    logger.item('Mode', 'mock (hardcoded example)');
    logger.item('Repository', result.repository);
    logger.item('Question', result.question);
    logger.item('Confidence', `${Math.round(result.confidence * 100)}%`);
    logger.blank();
    logger.raw(result.title);
    logger.blank();
    logger.raw(result.summary);

    result.steps.forEach((step, index) => {
      logger.blank();
      logger.raw(`${index + 1}. ${step.title}`);
      logger.raw(`   ${step.explanation}`);
      for (const citation of step.citations) {
        const symbol = citation.symbol === '' ? '' : ` (${citation.symbol})`;
        logger.raw(`   Source: ${citation.file}:${citation.startLine}-${citation.endLine}${symbol}`);
      }
    });

    logger.title('Sources');
    for (const source of result.sources) {
      logger.item(
        `${source.file}:${source.startLine}-${source.endLine}`,
        `${source.symbol} — ${source.whyRelevant}`,
      );
    }

    logger.title('Follow-up questions');
    for (const followUp of result.followUpQuestions) {
      logger.item(followUp);
    }
    return;
  }

  logger.title('CodeTwin · Mentor');
  logger.item('Repository', result.repository);
  logger.item('Question', result.question);
  logger.item('Model', `${result.provider} (${result.model})`);
  logger.blank();
  logger.raw(result.answer);

  if (result.citations.length > 0) {
    logger.title('Sources used');
    for (const citation of result.citations) {
      logger.item(
        `${citation.path}:${citation.startLine}-${citation.endLine}`,
        citation.symbol === '' ? undefined : citation.symbol,
      );
    }
  }
}

function printScaffoldView(view: ScaffoldView): void {
  logger.title(view.usedMock ? 'CodeTwin · Scaffold (mock)' : 'CodeTwin · Scaffold');
  if (view.usedMock) {
    logger.item('Mode', 'mock (hardcoded example; nothing was written)');
  }
  logger.item('Feature', view.feature);
  logger.item('Branch', view.branch);
  if (view.usedMock && view.confidence !== undefined) {
    logger.item('Confidence', `${Math.round(view.confidence * 100)}%`);
  }
  if (view.modelLabel !== undefined) {
    logger.item('Model', view.modelLabel);
  }
  logger.blank();
  if (view.title !== undefined) {
    logger.raw(view.title);
    logger.blank();
  }
  logger.raw(view.summary);

  logger.title('Proposed files');
  view.files.forEach((file, index) => {
    logger.blank();
    logger.raw(`${index + 1}. ${file.path} [${file.action}] (${file.language})`);
    logger.raw(`   ${file.description}`);
    logger.blank();
    logger.divider(64);
    logger.raw(file.code.replace(/\s+$/, ''));
    logger.divider(64);
  });

  logger.title('Git commands');
  logger.raw('Review the snippets first. CodeTwin did not write files or run these commands.');
  view.gitCommands.forEach((command, index) => {
    logger.blank();
    logger.raw(`${index + 1}. ${command.label}`);
    logger.raw(`   $ ${command.command}`);
  });

  logger.title('Notes');
  for (const note of view.notes) {
    logger.item(note);
  }

  if (view.sources !== undefined && view.sources.length > 0) {
    logger.title('Sources used');
    for (const source of view.sources) {
      logger.item(
        `${source.path}:${source.startLine}-${source.endLine}`,
        source.symbol === '' ? undefined : source.symbol,
      );
    }
  }
}

function printScaffoldResult(result: ScaffoldResult | MockScaffoldResponse): void {
  if (isMockScaffoldResponse(result)) {
    printScaffoldView({
      usedMock: true,
      title: result.title,
      feature: result.feature,
      branch: result.branch,
      summary: result.summary,
      confidence: result.confidence,
      files: result.files.map((file) => ({
        path: file.path,
        action: file.action,
        language: file.language,
        description: file.description,
        code: file.content,
      })),
      gitCommands: result.gitCommands.map((command) => ({ label: command.label, command: command.command })),
      notes: [...result.notes],
    });
    return;
  }

  printScaffoldView({
    usedMock: false,
    feature: result.feature,
    branch: result.branch,
    summary: result.summary,
    modelLabel: `${result.provider} (${result.model})`,
    files: result.files.map((file) => ({
      path: file.path,
      action: file.action,
      language: file.language,
      description: file.description,
      code: file.code,
    })),
    gitCommands: result.gitCommands.map((command) => ({ label: command.label, command: command.command })),
    notes: [...result.notes],
    sources: result.sources.map((source) => ({
      path: source.path,
      startLine: source.startLine,
      endLine: source.endLine,
      symbol: source.symbol,
    })),
  });
}

async function withSpinner<T>(startText: string, doneText: string, action: () => Promise<T>): Promise<T> {
  logger.startSpinner(startText);
  try {
    const result = await action();
    logger.succeedSpinner(doneText);
    return result;
  } catch (error) {
    logger.stopSpinner();
    throw error;
  }
}

function fallbackReason(error: unknown): string | null {
  // Use mock data only when the index or the model service is unavailable.
  // Invalid model output (bad paths, secrets, broken JSON) must fail clearly.
  if (
    error instanceof AgentError &&
    (error.code === 'NO_INDEX' || error.code === 'NO_PROVIDER' || error.code === 'PROVIDER_ERROR')
  ) {
    return error.message;
  }
  return null;
}

function reportFallback(reason: string): void {
  stderrLogger.warn(`Real mode is not available: ${reason}`);
  stderrLogger.warn('Showing a fixed mock example instead. Fix the issue above for real results, or keep --mock to skip real mode.');
}

async function runIndexCommand(targetPath: string, options: OutputOptions): Promise<void> {
  if (options.mock) {
    const result = createMockIndexResponse(targetPath);
    if (options.json) {
      printJson(result);
    } else {
      printIndexResult(result);
    }
    return;
  }

  const result = options.json
    ? await new IndexerAgent().index(targetPath)
    : await withSpinner(
        `Reading files in ${targetPath} and building the index...`,
        'Repository indexed.',
        () => new IndexerAgent().index(targetPath),
      );

  if (options.json) {
    printJson(result);
  } else {
    printIndexResult(result);
  }
}

async function runAskCommand(question: string | undefined, options: OutputOptions): Promise<void> {
  const cleanQuestion = (question ?? '').trim();

  if (options.mock) {
    const result = createMockMentorResponse(cleanQuestion === '' ? DEFAULT_MOCK_QUESTION : cleanQuestion);
    if (options.json) {
      printJson(result);
    } else {
      printMentorResult(result);
    }
    return;
  }

  if (cleanQuestion === '') {
    throw new AgentError(
      'Please provide a question. Example: codetwin ask "How does a note get saved?"',
      'INVALID_INPUT',
    );
  }

  try {
    const result = options.json
      ? await new MentorAgent().ask(cleanQuestion)
      : await withSpinner(
          'Searching the index and asking the model...',
          'Answer ready.',
          () => new MentorAgent().ask(cleanQuestion),
        );
    if (options.json) {
      printJson(result);
    } else {
      printMentorResult(result);
    }
  } catch (error) {
    const reason = fallbackReason(error);
    if (reason === null) throw error;
    reportFallback(reason);
    const mockResult = createMockMentorResponse(cleanQuestion);
    if (options.json) {
      printJson(mockResult);
    } else {
      printMentorResult(mockResult);
    }
  }
}

async function runScaffoldCommand(feature: string | undefined, options: OutputOptions): Promise<void> {
  const cleanFeature = (feature ?? '').replace(/\s+/g, ' ').trim();

  if (options.mock) {
    const result = createMockScaffoldResponse(cleanFeature === '' ? DEFAULT_MOCK_FEATURE : cleanFeature);
    if (options.json) {
      printJson(result);
    } else {
      printScaffoldResult(result);
    }
    return;
  }

  if (cleanFeature === '') {
    throw new AgentError(
      'Please describe the feature you want to add. Example: codetwin scaffold "Add a search method"',
      'INVALID_INPUT',
    );
  }

  try {
    const result = options.json
      ? await new ScaffolderAgent().scaffold(cleanFeature)
      : await withSpinner(
          'Searching the index and drafting the change...',
          'Draft ready.',
          () => new ScaffolderAgent().scaffold(cleanFeature),
        );
    if (options.json) {
      printJson(result);
    } else {
      printScaffoldResult(result);
    }
  } catch (error) {
    const reason = fallbackReason(error);
    if (reason === null) throw error;
    reportFallback(reason);
    const mockResult = createMockScaffoldResponse(cleanFeature);
    if (options.json) {
      printJson(mockResult);
    } else {
      printScaffoldResult(mockResult);
    }
  }
}

const program = new Command();

program
  .name('codetwin')
  .description('Understand a codebase faster: index it, ask how it works, and draft a small feature change.')
  .version(VERSION, '-v, --version', 'Show the CodeTwin version')
  .showHelpAfterError('(Run "codetwin --help" for usage.)')
  .addHelpText(
    'after',
    `
Examples:
  codetwin index .
  codetwin ask "How does a note get saved?"
  codetwin ask --mock
  codetwin scaffold "Add a search method" --mock

Environment variables:
  CODETWIN_LLM            auto (default), ollama, or openai
  OLLAMA_HOST             default http://127.0.0.1:11434
  OLLAMA_MODEL            default qwen2.5-coder:7b
  OPENAI_API_KEY          needed only for the OpenAI provider
  OPENAI_MODEL            default gpt-4o-mini
  OPENAI_BASE_URL         optional OpenAI-compatible base URL
  CODETWIN_LLM_TIMEOUT_MS request timeout in milliseconds (default 60000)
`,
  )
  .action(() => {
    program.outputHelp();
  });

program
  .command('index')
  .description('Read a repository and build a local vector index for ask and scaffold.')
  .argument('[path]', 'Folder to index', '.')
  .option('--mock', 'Use fixed example data. No files are read and no index is written.')
  .option('--json', 'Print raw JSON only.')
  .action(async (targetPath: string, options: OutputOptions) => {
    await runIndexCommand(targetPath, options);
  });

program
  .command('ask')
  .description('Ask how the codebase works and get an answer with file and line citations.')
  .argument('[question]', 'Question about the repository (optional with --mock)')
  .option('--mock', 'Use a fixed example answer. No model or index is needed.')
  .option('--json', 'Print raw JSON only.')
  .action(async (question: string | undefined, options: OutputOptions) => {
    await runAskCommand(question, options);
  });

program
  .command('scaffold')
  .description('Draft a small feature change with copy-ready snippets and Git commands.')
  .argument('[feature]', 'Feature to add (optional with --mock)')
  .option('--mock', 'Use a fixed example change. No model, index, or file write is needed.')
  .option('--json', 'Print raw JSON only.')
  .action(async (feature: string | undefined, options: OutputOptions) => {
    await runScaffoldCommand(feature, options);
  });

async function main(): Promise<void> {
  await program.parseAsync(process.argv);
}

main().catch((error: unknown) => {
  logger.stopSpinner();
  const message = error instanceof AgentError ? error.message : formatError(error);
  stderrLogger.error(message);
  if (error instanceof AgentError) {
    if (error.code === 'NO_INDEX' || error.code === 'NO_PROVIDER') {
      stderrLogger.info('Tip: add --mock to try the interface without Ollama or an index.');
    } else if (error.code === 'INVALID_MODEL_OUTPUT') {
      stderrLogger.info('Tip: try a smaller feature request, use a different model, or run with --mock.');
    }
  }
  process.exitCode = 1;
});
