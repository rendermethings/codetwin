# CodeTwin

CodeTwin is a local-first CLI helper for learning a codebase. It helps a new contributor in three steps:

- **Index** a repository into a local vector index.
- **Ask** how the code works and get an answer with file and line citations.
- **Scaffold** a small feature change with copy-ready files and Git commands.

CodeTwin uses Ollama for local answers and can fall back to OpenAI. It also has a full **mock mode** that needs no model, no API key, and no index. You can try the whole interface immediately.

[Visit the CodeTwin landing page](https://rendermethings.github.io/codetwin/).

## Demo

![CodeTwin terminal demo showing mock index, a cited mentor walkthrough, and scaffold Git commands](docs/demo.png)

The screenshot shows a shortened mock run. Run the commands below from the repository root after `bash setup.sh`. They use fixed mock data for the example `acme/notes-service` repository, so no model or API key is needed.

### 1. Index a repository

```bash
$ node dist/index.js index --mock
CodeTwin · Index (mock)
• Mode: mock (hardcoded example; no files were read or written)
• Repository: repository
• Source: .
• Files indexed: 8
• Chunks created: 48
• Vector store: vectra (mock: no index was written)
• Embedding model: mock-embeddings (384 dimensions)

Example files
• package.json: json · 3 chunks
• README.md: markdown · 4 chunks
• src/index.ts: typescript · 7 chunks
• src/notes.ts: typescript · 9 chunks
...
```

### 2. Ask how the code works

```bash
$ node dist/index.js ask --mock
CodeTwin · Mentor (mock)
• Mode: mock (hardcoded example)
• Repository: acme/notes-service
• Question: How does a note get created and saved?
• Confidence: 93%

How a note is created and saved
...
1. Trace the HTTP entry point
   A POST request to /notes is handled in registerNoteRoutes. ...
   Source: src/routes/notes.ts:12-27 (registerNoteRoutes)

2. Validate and create the note
   NoteStore.create trims the title and throws a ValidationError ...
   Source: src/notes.ts:22-41 (NoteStore.create)
...
Sources
• src/routes/notes.ts:12-27: registerNoteRoutes — HTTP entry point that accepts requests to create a note.
• src/notes.ts:22-41: NoteStore.create — Validation and creation logic for a new note.
• src/storage.ts:12-27: FileStorage.save — Persistence step called after a note is created.
• tests/notes.test.ts:5-12: creates and lists notes — Test that pins the expected trimming and listing behavior.

Follow-up questions
• Where is validation handled for empty titles?
• How do I add a search method to NoteStore?
• Which tests cover note creation?
```

### 3. Draft a feature change

```bash
$ node dist/index.js scaffold "Add a search method" --mock
CodeTwin · Scaffold (mock)
• Mode: mock (hardcoded example; nothing was written)
• Feature: Add a search method
• Branch: codetwin/mock-add-a-search-method
• Confidence: 90%

Add keyword search to NoteStore
...
Proposed files

1. src/notes.ts [modify] (typescript)
   Add a search(query) method that matches titles and bodies without caring about case.
...
Git commands
Review the snippets first. CodeTwin did not write files or run these commands.

1. Create a feature branch
   $ git checkout -b codetwin/mock-add-a-search-method
2. Stage the generated files
   $ git add src/notes.ts tests/notes.test.ts
3. Commit the change
   $ git commit -m "feat: add keyword search to NoteStore"
4. Run the tests
   $ npm test
```

The output above is shortened with `...`. Run the commands to see the full steps, code snippets, and source list. The demo is mock data. To use your own repository, see [Quick start](#quick-start) and [Using Ollama for local answers](#using-ollama-for-local-answers).

## Requirements

- Node.js 20 or newer, with npm.
- Optional: [Ollama](https://ollama.com) for local model answers. The default model is `qwen2.5-coder:7b`.
- Optional: an OpenAI API key for the OpenAI fallback. The default model is `gpt-4o-mini`.

You do not need Ollama, OpenAI, or an index to use `--mock`.

## Quick start

Run the setup script from the repository root:

```bash
bash setup.sh
```

The script checks Node.js, installs dependencies, type-checks, builds, runs tests, and checks the CLI in mock mode. It does not start Ollama or change your global setup.

Try the interface without any model or index:

```bash
node dist/index.js index --mock
node dist/index.js ask --mock
node dist/index.js scaffold "Add a search method" --mock
```

You can also run the TypeScript source directly:

```bash
npm run dev -- ask --mock
```

To use the shorter `codetwin` command, run `npm link` once in the repository root. This is optional.

## Commands

### `codetwin index [path]`

Reads text files under `path` (default `.`) and builds a local vector index.

```bash
node dist/index.js index .
node dist/index.js index ./my-project
node dist/index.js index . --mock
```

The index is written to `.codetwin/vectra`. Small metadata is written to `.codetwin/index-meta.json`. Both stay local and are ignored by Git.

Indexing is a snapshot. Run `index` again after files change.

### `codetwin ask [question]`

Answers a question about the indexed repository. CodeTwin lists the retrieved sources with exact file paths and line ranges, such as `src/notes.ts:22-41`. The model is asked to cite files in its answer. If the answer has no matching citation, CodeTwin adds the source list to the end of the answer.

```bash
node dist/index.js ask "How does a note get created and saved?"
node dist/index.js ask "Where is validation handled?" --json
node dist/index.js ask --mock
```

The question is optional only in mock mode. Without `--mock`, CodeTwin searches the local index, sends the best matching chunks to the model, and lists the sources it used.

### `codetwin scaffold [feature]`

Drafts a small feature change from the indexed code. It returns:

- A feature branch name.
- One or more file snippets with an action (`create` or `modify`).
- Suggested Git commands.

```bash
node dist/index.js scaffold "Add a search method to NoteStore"
node dist/index.js scaffold --mock
```

CodeTwin does **not** write files or run Git commands in real or mock mode. Review each snippet, copy it into your repository, then run the commands yourself.

The scaffolder checks each generated file before it shows the result:

- Paths must be relative, safe, and not inside `.git` or common secret folders.
- `.env` files, keys, certificates, and credential files are rejected.
- Common real secret patterns (cloud keys, personal access tokens, private keys) are rejected.
- Empty code, duplicate paths, invalid actions, and more than 6 files are rejected.

If any check fails, CodeTwin shows an error and returns no snippets. It does not fall back to mock data for an invalid model result.

### Options

| Option | Commands | Meaning |
| --- | --- | --- |
| `--mock` | `index`, `ask`, `scaffold` | Use fixed example data. No model, API key, or vector index is needed. |
| `--json` | `index`, `ask`, `scaffold` | Print raw JSON to stdout. Warnings and errors go to stderr. |
| `-h, --help` | all | Show help for the CLI or a command. |
| `-v, --version` | all | Show the CodeTwin version. |

## Mock mode and automatic fallback

Add `--mock` to any command to get a hardcoded, realistic example. The example uses a small `acme/notes-service` repository:

- `index --mock` shows 8 files and 48 chunks. It reads nothing and writes no index.
- `ask --mock` shows a 4-step walkthrough with 4 cited sources and follow-up questions.
- `scaffold --mock` shows a complete `search()` method for `src/notes.ts`, tests in `tests/notes.test.ts`, and 4 Git commands.

In real mode, `ask` and `scaffold` also fall back to mock data when:

- the index is missing,
- Ollama is not reachable and no OpenAI key is set, or
- the model request fails (for example, the model is not available).

In these cases the CLI prints a warning on stderr and shows a mock result. It exits with code 0, so you can still see the interface. The `index` command does not fall back on errors; a bad path or an empty folder exits with code 1 and a short error message.

Scaffolder validation errors are not hidden. Invalid JSON, unsafe paths, secret-like code, or too many files stop the command with exit code 1 and a clear error message.

## Using Ollama for local answers

1. Install Ollama from [https://ollama.com](https://ollama.com).
2. Start the Ollama app, or run `ollama serve`.
3. Pull the model once:

```bash
ollama pull qwen2.5-coder:7b
```

4. Index your project and ask a question:

```bash
node dist/index.js index .
node dist/index.js ask "How does this project handle errors?"
```

CodeTwin checks `http://127.0.0.1:11434` by default. In `auto` mode it uses Ollama when the server is reachable. If Ollama is not reachable and `OPENAI_API_KEY` is set, it tries OpenAI instead.

## Using OpenAI as a fallback

Set your API key in the shell:

```bash
export OPENAI_API_KEY="your-key-here"
node dist/index.js ask "How does authentication work?"
```

You can also force OpenAI and skip the Ollama check:

```bash
CODETWIN_LLM=openai node dist/index.js ask "How does authentication work?"
```

For an OpenAI-compatible server, set `OPENAI_BASE_URL` to its base URL (for example `https://example.com/v1`).

## Configuration

Environment variables are read when a command runs.

| Variable | Default | Meaning |
| --- | --- | --- |
| `CODETWIN_LLM` | `auto` | Provider choice: `auto`, `ollama`, or `openai`. `auto` tries Ollama first, then OpenAI. |
| `OLLAMA_HOST` | `http://127.0.0.1:11434` | Ollama server address. `OLLAMA_BASE_URL` is also accepted. |
| `OLLAMA_MODEL` | `qwen2.5-coder:7b` | Chat model for Ollama. `CODETWIN_OLLAMA_MODEL` is also accepted. |
| `OPENAI_API_KEY` | unset | Key for the OpenAI fallback. Leave unset to disable OpenAI. |
| `OPENAI_MODEL` | `gpt-4o-mini` | Chat model for OpenAI. `CODETWIN_OPENAI_MODEL` is also accepted. |
| `OPENAI_BASE_URL` | unset | Optional base URL for an OpenAI-compatible endpoint. |
| `CODETWIN_LLM_TIMEOUT_MS` | `60000` | Request timeout for a model call, in milliseconds. |
| `NO_COLOR` | unset | Set to any value to turn off colored output. |

Never commit real keys. Put local values in your shell, not in the repository.

## How it works

1. **Indexer** (`src/agents/indexer.ts`)
   - Scans the folder with `glob`.
   - Skips dependencies, build output, Git data, lockfiles, dotfiles, files over 512 KiB, binary files, and common secret or credential files.
   - Splits code into line-bounded chunks (up to about 70 lines or 2800 characters, with an 8-line overlap). Markdown files are split by headings first.
   - Finds a symbol name for each chunk, such as a function, class, or heading.
   - Creates local 384-dimension embeddings with a deterministic hash method. No embedding server or API key is needed.
   - Stores chunks and vectors in a local [Vectra](https://github.com/Stevenic/vectra) index.

2. **Mentor** (`src/agents/mentor.ts`)
   - Embeds the question with the same local method.
   - Retrieves the top matching chunks (6 by default).
   - Builds a prompt with exact source headers such as `src/notes.ts:22-41`.
   - Sends the prompt to Ollama or OpenAI and returns the answer with its source list. If the model omits all matching citations, CodeTwin appends the retrieved source list to the answer.

3. **Scaffolder** (`src/agents/scaffolder.ts`)
   - Retrieves relevant chunks for the feature request.
   - Asks the model for JSON with a summary and file list.
   - Parses the JSON, checks every file, and rejects the whole proposal when any check fails.
   - Builds shell-quoted Git commands for creating a branch, staging files, and committing.

The CLI (`src/index.ts`) uses Commander for arguments, the shared logger for output, and the mock data builders for `--mock` or fallback mode.

## Project structure

```text
.
├── package.json
├── tsconfig.json
├── .gitignore
├── README.md
├── setup.sh
├── vitest.config.ts
├── docs
│   ├── .nojekyll
│   ├── demo.png
│   └── index.html
├── src
│   ├── index.ts
│   ├── agents
│   │   ├── indexer.ts
│   │   ├── mentor.ts
│   │   └── scaffolder.ts
│   └── utils
│       ├── logger.ts
│       └── mockData.ts
└── tests
    └── codetwin.test.ts
```

`.codetwin/` holds local index data and is ignored by Git.

## Development

| Command | Purpose |
| --- | --- |
| `npm run dev -- <args>` | Run the TypeScript CLI with `tsx`. Example: `npm run dev -- ask --mock`. |
| `npm run build` | Compile to `dist/` with TypeScript. |
| `npm start -- <args>` | Run the built CLI. Example: `npm start -- ask --mock`. |
| `npm run typecheck` | Run TypeScript checks without writing files. |
| `npm test` | Run the Vitest suite once. |
| `npm run test:watch` | Run Vitest in watch mode. |
| `npm run setup` | Run `setup.sh`. |

The test suite covers local embeddings, Markdown chunking, indexing and retrieval, friendly errors for missing indexes and input, mock data shapes, Ollama timeouts and OpenAI fallback, scaffold output checks, and the CLI in mock, fallback, and error modes.

## Troubleshooting

**"Ollama is not reachable"**

Start Ollama with the app or `ollama serve`. Then check that the model exists with `ollama pull qwen2.5-coder:7b`. To continue without a model, add `--mock`. `ask` and `scaffold` also fall back to mock data automatically with a warning.

**"The vector index is missing" or "No CodeTwin index was found"**

Run `node dist/index.js index .` from the repository root. Run it again after code changes. If you only want to see the interface, add `--mock`.

**The answer looks like an example about `acme/notes-service`**

Mock mode is active. Check stderr for the fallback warning. Make sure you have a real index and a running model or OpenAI key, and remove `--mock`.

**"OpenAI needs OPENAI_API_KEY"**

Set `OPENAI_API_KEY` in your shell, switch to Ollama, or use `--mock`.

**The model is slow or times out**

Increase the timeout, for example:

```bash
CODETWIN_LLM_TIMEOUT_MS=120000 node dist/index.js ask "How does this project start?"
```

**The scaffolder shows mock data instead of a real draft**

The real model request failed. Read the warning on stderr. To get a real draft, start Ollama or set `OPENAI_API_KEY`, then run the command again. If the model returns invalid JSON, unsafe paths, or secret-like code, CodeTwin stops with an error instead of showing mock data. Try a smaller feature request, use a different model, or use `--mock` to see the expected output shape.

**The index includes files I do not want**

Do not commit `.codetwin/`. Remove it, then re-index after moving sensitive files outside the folder or adding them to your own ignore rules. CodeTwin already skips common secret, key, credential, and `.env` files, but you should still check what is inside the folder before indexing.

## License

MIT. See [LICENSE](LICENSE).
