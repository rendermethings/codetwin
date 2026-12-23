/**
 * Hardcoded mock responses for `--mock` mode.
 *
 * Mock mode lets users try the full CLI experience without Ollama, OpenAI, or a
 * vector database. The data below describes a small example repository,
 * "acme/notes-service", so every mock answer looks consistent and realistic.
 * Nothing in this file reads files, calls a model, or touches a database.
 */

export const DEFAULT_MOCK_QUESTION = 'How does a note get created and saved?';
export const DEFAULT_MOCK_FEATURE = 'Add a search method to NoteStore';
export const MOCK_REPOSITORY_NAME = 'acme/notes-service';

export interface MockIndexedFile {
  path: string;
  language: string;
  chunks: number;
}

export interface MockIndexResponse {
  mode: 'mock';
  repository: string;
  sourcePath: string;
  filesIndexed: number;
  chunksCreated: number;
  vectorStore: string;
  embeddingModel: string;
  collection: string;
  files: MockIndexedFile[];
}

export interface MockCitation {
  file: string;
  startLine: number;
  endLine: number;
  symbol: string;
}

export interface MockTutorialStep {
  title: string;
  explanation: string;
  citations: MockCitation[];
}

export interface MockSource extends MockCitation {
  whyRelevant: string;
}

export interface MockMentorResponse {
  mode: 'mock';
  repository: string;
  question: string;
  title: string;
  summary: string;
  confidence: number;
  steps: MockTutorialStep[];
  sources: MockSource[];
  followUpQuestions: string[];
}

export interface MockScaffoldFile {
  path: string;
  action: 'create' | 'modify';
  language: string;
  description: string;
  content: string;
}

export interface MockGitCommand {
  label: string;
  command: string;
}

export interface MockScaffoldResponse {
  mode: 'mock';
  feature: string;
  title: string;
  summary: string;
  confidence: number;
  branch: string;
  files: MockScaffoldFile[];
  gitCommands: MockGitCommand[];
  notes: string[];
}

const MOCK_INDEX_FILES: readonly MockIndexedFile[] = [
  { path: 'package.json', language: 'json', chunks: 3 },
  { path: 'README.md', language: 'markdown', chunks: 4 },
  { path: 'src/index.ts', language: 'typescript', chunks: 7 },
  { path: 'src/notes.ts', language: 'typescript', chunks: 9 },
  { path: 'src/storage.ts', language: 'typescript', chunks: 6 },
  { path: 'src/routes/notes.ts', language: 'typescript', chunks: 8 },
  { path: 'tests/notes.test.ts', language: 'typescript', chunks: 9 },
  { path: 'tsconfig.json', language: 'json', chunks: 2 },
];

const MOCK_SOURCES: readonly MockSource[] = [
  {
    file: 'src/routes/notes.ts',
    startLine: 12,
    endLine: 27,
    symbol: 'registerNoteRoutes',
    whyRelevant: 'HTTP entry point that accepts requests to create a note.',
  },
  {
    file: 'src/notes.ts',
    startLine: 22,
    endLine: 41,
    symbol: 'NoteStore.create',
    whyRelevant: 'Validation and creation logic for a new note.',
  },
  {
    file: 'src/storage.ts',
    startLine: 12,
    endLine: 27,
    symbol: 'FileStorage.save',
    whyRelevant: 'Persistence step called after a note is created.',
  },
  {
    file: 'tests/notes.test.ts',
    startLine: 5,
    endLine: 12,
    symbol: 'creates and lists notes',
    whyRelevant: 'Test that pins the expected trimming and listing behavior.',
  },
];

const MOCK_TUTORIAL_STEPS: readonly MockTutorialStep[] = [
  {
    title: 'Trace the HTTP entry point',
    explanation:
      'A POST request to /notes is handled in registerNoteRoutes. The handler reads title and body from the request, checks that both are strings, then calls noteStore.create(title, body). It returns HTTP 201 with the created note.',
    citations: [{ file: 'src/routes/notes.ts', startLine: 12, endLine: 27, symbol: 'registerNoteRoutes' }],
  },
  {
    title: 'Validate and create the note',
    explanation:
      'NoteStore.create trims the title and throws a ValidationError when the result is empty. It then assigns the next numeric id, adds a createdAt timestamp, saves the note through storage, and returns the new object.',
    citations: [{ file: 'src/notes.ts', startLine: 22, endLine: 41, symbol: 'NoteStore.create' }],
  },
  {
    title: 'Persist the note to disk',
    explanation:
      'FileStorage.save serializes the current notes array as JSON. It writes to a temporary file first and renames it into place, so a crash does not leave a half-written data file.',
    citations: [{ file: 'src/storage.ts', startLine: 12, endLine: 27, symbol: 'FileStorage.save' }],
  },
  {
    title: 'Confirm the behavior with tests',
    explanation:
      'The "creates and lists notes" test sends a title with extra spaces, checks that the saved title is trimmed, and verifies that store.list() returns the new note.',
    citations: [{ file: 'tests/notes.test.ts', startLine: 5, endLine: 12, symbol: 'creates and lists notes' }],
  },
];

const MOCK_FOLLOW_UPS: readonly string[] = [
  'Where is validation handled for empty titles?',
  'How do I add a search method to NoteStore?',
  'Which tests cover note creation?',
];

const NOTES_SOURCE = `export interface Note {
  id: number;
  title: string;
  body: string;
  createdAt: string;
}

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

export class NoteStore {
  private readonly notes: Note[] = [];
  private nextId = 1;

  create(title: string, body = ''): Note {
    const cleanTitle = title.trim();
    if (cleanTitle.length === 0) {
      throw new ValidationError('Note title must not be empty.');
    }

    const note: Note = {
      id: this.nextId++,
      title: cleanTitle,
      body: body.trim(),
      createdAt: new Date().toISOString(),
    };
    this.notes.push(note);
    return note;
  }

  list(): Note[] {
    return [...this.notes];
  }

  search(query: string): Note[] {
    const needle = query.trim().toLowerCase();
    if (needle.length === 0) return [];

    return this.notes.filter(
      (note) =>
        note.title.toLowerCase().includes(needle) ||
        note.body.toLowerCase().includes(needle),
    );
  }

  remove(id: number): boolean {
    const index = this.notes.findIndex((note) => note.id === id);
    if (index === -1) return false;
    this.notes.splice(index, 1);
    return true;
  }
}
`;

const NOTES_TEST_SOURCE = `import { describe, expect, it } from 'vitest';
import { NoteStore, ValidationError } from '../src/notes.js';

describe('NoteStore.search', () => {
  it('matches titles and bodies without caring about case', () => {
    const store = new NoteStore();
    store.create('Shopping list', 'Milk and bread');
    store.create('Release plan', 'Ship the SEARCH endpoint');

    expect(store.search('milk')).toHaveLength(1);
    expect(store.search('  search ').map((note) => note.title)).toEqual(['Release plan']);
  });

  it('returns an empty list for an empty query', () => {
    const store = new NoteStore();
    store.create('Anything', '');
    expect(store.search('   ')).toEqual([]);
  });

  it('still rejects empty titles', () => {
    const store = new NoteStore();
    expect(() => store.create('   ')).toThrow(ValidationError);
  });
});
`;

const MOCK_SCAFFOLD_FILES: readonly MockScaffoldFile[] = [
  {
    path: 'src/notes.ts',
    action: 'modify',
    language: 'typescript',
    description: 'Add a search(query) method that matches titles and bodies without caring about case.',
    content: NOTES_SOURCE,
  },
  {
    path: 'tests/notes.test.ts',
    action: 'modify',
    language: 'typescript',
    description: 'Add tests for case-insensitive search, empty queries, and title validation.',
    content: NOTES_TEST_SOURCE,
  },
];

function slugify(value: string, maxLength = 32): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '');
  return slug === '' ? 'mock-feature' : slug;
}

function repositoryNameFromSource(sourcePath: string): string {
  const normalized = sourcePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const base = normalized.split('/').pop() ?? '';
  const cleaned = base.replace(/\.git$/i, '').trim();
  return cleaned === '' || cleaned === '.' || cleaned === '..' ? 'repository' : cleaned;
}

function copyIndexedFiles(): MockIndexedFile[] {
  return MOCK_INDEX_FILES.map((file) => ({ ...file }));
}

function copySteps(): MockTutorialStep[] {
  return MOCK_TUTORIAL_STEPS.map((step) => ({
    ...step,
    citations: step.citations.map((citation) => ({ ...citation })),
  }));
}

function copySources(): MockSource[] {
  return MOCK_SOURCES.map((source) => ({ ...source }));
}

function copyScaffoldFiles(): MockScaffoldFile[] {
  return MOCK_SCAFFOLD_FILES.map((file) => ({ ...file }));
}

/** Build a realistic mock result for `codetwin index <path> --mock`. */
export function createMockIndexResponse(sourcePath = '.', repositoryName?: string): MockIndexResponse {
  const repository = repositoryName?.trim() || repositoryNameFromSource(sourcePath);
  const files = copyIndexedFiles();
  const chunksCreated = files.reduce((total, file) => total + file.chunks, 0);

  return {
    mode: 'mock',
    repository,
    sourcePath,
    filesIndexed: files.length,
    chunksCreated,
    vectorStore: 'vectra (mock: no index was written)',
    embeddingModel: 'mock-embeddings (384 dimensions)',
    collection: `codetwin_mock_${slugify(repository, 24).replace(/-/g, '_')}`,
    files,
  };
}

/** Build a realistic mock tutorial for `codetwin ask <question> --mock`. */
export function createMockMentorResponse(
  question: string = DEFAULT_MOCK_QUESTION,
  repository: string = MOCK_REPOSITORY_NAME,
): MockMentorResponse {
  const cleanQuestion = question.trim() || DEFAULT_MOCK_QUESTION;

  return {
    mode: 'mock',
    repository,
    question: cleanQuestion,
    title: 'How a note is created and saved',
    summary: `Mock walkthrough for "${cleanQuestion}". This answer is hardcoded so you can test the CLI without Ollama, OpenAI, or a vector database. The cited files describe the example acme/notes-service repository.`,
    confidence: 0.93,
    steps: copySteps(),
    sources: copySources(),
    followUpQuestions: [...MOCK_FOLLOW_UPS],
  };
}

/** Build a realistic mock scaffold for `codetwin scaffold <feature> --mock`. */
export function createMockScaffoldResponse(feature: string = DEFAULT_MOCK_FEATURE): MockScaffoldResponse {
  const cleanFeature = feature.trim() || DEFAULT_MOCK_FEATURE;
  const slug = slugify(cleanFeature);
  const branch = `codetwin/mock-${slug}`;
  const files = copyScaffoldFiles();

  return {
    mode: 'mock',
    feature: cleanFeature,
    title: 'Add keyword search to NoteStore',
    summary: `Mock scaffold for "${cleanFeature}". This fixed example adds a search() method to NoteStore with tests. It shows the files and Git commands CodeTwin would prepare in a sandbox. Mock mode writes nothing to disk.`,
    confidence: 0.9,
    branch,
    files,
    gitCommands: [
      { label: 'Create a feature branch', command: `git checkout -b ${branch}` },
      { label: 'Stage the generated files', command: 'git add src/notes.ts tests/notes.test.ts' },
      { label: 'Commit the change', command: 'git commit -m "feat: add keyword search to NoteStore"' },
      { label: 'Run the tests', command: 'npm test' },
    ],
    notes: [
      'Mock mode is active: no files were written and no Git commands were run.',
      'The example adds keyword search to a notes store. Review both snippets before applying them to your repository.',
    ],
  };
}
