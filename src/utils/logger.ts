import { Chalk, type ChalkInstance } from 'chalk';
import ora from 'ora';

type Spinner = ReturnType<typeof ora>;
type MessageLevel = 'debug' | 'info' | 'warn' | 'error';

export type LogLevel = MessageLevel | 'silent';

export interface LoggerOptions {
  /** Minimum level to print. Defaults to "info". */
  level?: LogLevel;
  /** Force colors on or off. By default colors follow the terminal. */
  color?: boolean;
  /** Where normal messages are written. Defaults to stdout. */
  stream?: NodeJS.WritableStream;
}

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

/** Turn any thrown value into one short, user-friendly sentence. */
export function formatError(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === 'TimeoutError' || error.name === 'AbortError') {
      return 'The operation timed out. Check your network or local model and try again.';
    }
    const message = error.message.trim();
    if (message !== '') return message;
    return error.name || 'An unknown error occurred.';
  }

  if (typeof error === 'string' && error.trim() !== '') {
    return error.trim();
  }

  return 'An unknown error occurred.';
}

/**
 * Small colored logger with progress spinners.
 * All messages go through this class so output stays consistent across agents.
 */
export class Logger {
  private readonly threshold: number;
  private readonly stream: NodeJS.WritableStream;
  private readonly colorEnabled: boolean;
  private readonly paint: ChalkInstance;
  private spinner: Spinner | null = null;

  constructor(options: LoggerOptions = {}) {
    const level = options.level ?? 'info';
    this.threshold = LEVEL_PRIORITY[level];
    this.stream = options.stream ?? process.stdout;

    const defaultColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
    this.colorEnabled = options.color ?? defaultColor;
    this.paint = new Chalk({ level: this.colorEnabled ? 3 : 0 });
  }

  debug(message: string): void {
    this.write('debug', `${this.paint.gray('[debug]')} ${this.paint.gray(message)}`);
  }

  info(message: string): void {
    this.write('info', `${this.paint.cyan('i')} ${message}`);
  }

  success(message: string): void {
    this.write('info', `${this.paint.green('✔')} ${this.paint.green(message)}`);
  }

  warn(message: string): void {
    this.write('warn', `${this.paint.yellow('!')} ${this.paint.yellow(message)}`);
  }

  error(message: string): void {
    this.write('error', `${this.paint.red('✖')} ${this.paint.red(message)}`);
  }

  /** A bold heading with space above it. */
  title(text: string): void {
    this.write('info', `\n${this.paint.bold.cyan(text)}`);
  }

  /** A simple bullet line, optionally with a muted value. */
  item(label: string, value?: string): void {
    const suffix = value === undefined ? '' : `: ${this.paint.dim(value)}`;
    this.write('info', `${this.paint.cyan('•')} ${label}${suffix}`);
  }

  /** Print text without a prefix. Useful for tutorials, code, and diagrams. */
  raw(text: string): void {
    this.write('info', text);
  }

  /** Print an empty line. */
  blank(): void {
    this.write('info', '');
  }

  /** Print a dim horizontal divider. */
  divider(width = 48): void {
    const safeWidth = Math.max(8, Math.min(80, Math.floor(width)));
    this.write('info', this.paint.dim('─'.repeat(safeWidth)));
  }

  /** Start or replace the active spinner. */
  startSpinner(text: string): void {
    if (this.threshold >= LEVEL_PRIORITY.silent) return;
    this.stopSpinner();
    this.spinner = ora({ text, color: this.colorEnabled ? 'cyan' : false }).start();
  }

  /** Change the spinner text, starting a spinner if none is active. */
  updateSpinner(text: string): void {
    if (this.threshold >= LEVEL_PRIORITY.silent) return;
    if (this.spinner) {
      this.spinner.text = text;
    } else {
      this.startSpinner(text);
    }
  }

  /** Finish the spinner with a green check. Falls back to a normal success line. */
  succeedSpinner(text: string): void {
    if (this.spinner) {
      this.spinner.succeed(text);
      this.spinner = null;
    } else {
      this.success(text);
    }
  }

  /** Finish the spinner with a red cross. Falls back to a normal error line. */
  failSpinner(text: string): void {
    if (this.spinner) {
      this.spinner.fail(text);
      this.spinner = null;
    } else {
      this.error(text);
    }
  }

  /** Stop the spinner without printing a result. */
  stopSpinner(): void {
    if (this.spinner) {
      this.spinner.stop();
      this.spinner = null;
    }
  }

  /**
   * Run an async action with a spinner. The error is re-thrown so the caller
   * can decide how to report it with the right context.
   */
  async task<T>(text: string, action: () => Promise<T>): Promise<T> {
    this.startSpinner(text);
    try {
      const result = await action();
      this.succeedSpinner(text);
      return result;
    } catch (error) {
      this.failSpinner(text);
      throw error;
    }
  }

  private write(level: MessageLevel, line: string): void {
    if (LEVEL_PRIORITY[level] < this.threshold) return;
    this.stream.write(`${line}\n`);
  }
}

/** Shared logger used by the CLI and agents. */
export const logger = new Logger();

export default logger;
