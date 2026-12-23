#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  BOLD="$(printf '\033[1m')"
  GREEN="$(printf '\033[32m')"
  CYAN="$(printf '\033[36m')"
  YELLOW="$(printf '\033[33m')"
  RED="$(printf '\033[31m')"
  RESET="$(printf '\033[0m')"
else
  BOLD=""
  GREEN=""
  CYAN=""
  YELLOW=""
  RED=""
  RESET=""
fi

step() {
  printf '%s==>%s %s\n' "$CYAN" "$RESET" "$1"
}

ok() {
  printf '%s  ok%s %s\n' "$GREEN" "$RESET" "$1"
}

note() {
  printf '%s  note%s %s\n' "$YELLOW" "$RESET" "$1"
}

fail() {
  printf '%sError:%s %s\n' "$RED" "$RESET" "$1" >&2
  exit 1
}

printf '%sCodeTwin setup%s\n\n' "$BOLD" "$RESET"

step "Checking Node.js and npm"
if ! command -v node >/dev/null 2>&1; then
  fail "Node.js is not installed. Install Node.js 20 or newer from https://nodejs.org and run this script again."
fi
if ! command -v npm >/dev/null 2>&1; then
  fail "npm is not installed. Install Node.js 20 or newer (npm comes with it) and run this script again."
fi

NODE_MAJOR="$(node -p 'Number(process.versions.node.split(".")[0])')"
if [ "$NODE_MAJOR" -lt 20 ]; then
  fail "Node.js 20 or newer is required. Found $(node --version)."
fi
ok "Node.js $(node --version), npm $(npm --version)"

if [ ! -f package.json ]; then
  fail "package.json was not found in $SCRIPT_DIR."
fi

step "Installing dependencies"
if [ -f package-lock.json ]; then
  npm ci --no-audit --no-fund
else
  npm install --no-audit --no-fund
fi
ok "Dependencies installed"

step "Type-checking and building"
npm run typecheck
npm run build
ok "Build output is in dist/"

step "Running tests"
npm test
ok "Tests passed"

step "Checking the built CLI in mock mode"
node dist/index.js index --mock --json > /dev/null
node dist/index.js ask --mock --json > /dev/null
node dist/index.js scaffold --mock --json > /dev/null
ok "index, ask, and scaffold respond without Ollama or an index"

printf '\n'
if command -v ollama >/dev/null 2>&1; then
  note "Ollama is installed at $(command -v ollama). Ollama is optional."
  note "For real answers, start Ollama, then run: ollama pull qwen2.5-coder:7b"
else
  note "Ollama is not installed. Ollama is optional. You can use --mock now."
  note "For local real answers later: install Ollama from https://ollama.com, start it, then run: ollama pull qwen2.5-coder:7b"
fi
note "OpenAI is also optional. Set OPENAI_API_KEY to use it when Ollama is not reachable."

printf '\n%sSetup complete.%s\n\n' "$GREEN" "$RESET"
printf 'Run these commands from the repository root:\n\n'
printf '  %sTry mock mode (no model or index needed)%s\n' "$BOLD" "$RESET"
printf '    node dist/index.js index --mock\n'
printf '    node dist/index.js ask --mock\n'
printf '    node dist/index.js scaffold "Add a search method" --mock\n\n'
printf '  %sUse your own repository%s\n' "$BOLD" "$RESET"
printf '    node dist/index.js index .\n'
printf '    node dist/index.js ask "How does this project start?"\n'
printf '    node dist/index.js scaffold "Add input validation"\n\n'
printf '  %sDevelopment shortcuts%s\n' "$BOLD" "$RESET"
printf '    npm run dev -- ask --mock\n'
printf '    npm test\n'
printf '    npm link   # optional: installs the "codetwin" command for this checkout\n\n'
