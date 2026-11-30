import { createWriteStream, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { Writable } from 'node:stream';
import pino, { type Logger } from 'pino';
import pretty from 'pino-pretty';
import { scrubDeep, scrub } from './redaction.js';

export type { Logger };

export interface LogLine {
  time: string;
  level: string;
  event: string;
  msg: string;
  runId?: string;
  adapter?: string;
  data?: unknown;
}

export interface LoggerOptions {
  /** Console level, or false for no console output (server mode). */
  console: string | false;
  /** Write the console to stderr (used with --json so stdout stays machine-readable). */
  consoleToStderr?: boolean;
  /** Path of run.log.jsonl (always recorded at debug). */
  filePath?: string;
  /** Receives every line at info+ (already redacted) — feeds the web UI's SSE stream. */
  onLine?: (line: LogLine) => void;
  base?: Record<string, unknown>;
}

const LEVEL_NAMES: Record<number, string> = { 10: 'trace', 20: 'debug', 30: 'info', 40: 'warn', 50: 'error', 60: 'fatal' };

/**
 * Pino logger with three sinks: pretty console, JSONL run file, and an in-process listener.
 * Every argument is scrubbed of registered secrets before it reaches any sink.
 * Convention: log.info({ event: 'adapter.started', data: {...} }, 'message').
 */
export function createLogger(opts: LoggerOptions): { log: Logger; close: () => Promise<void> } {
  const streams: pino.StreamEntry[] = [];
  let file: ReturnType<typeof createWriteStream> | undefined;

  if (opts.console !== false) {
    streams.push({
      level: opts.console as pino.Level,
      stream: pretty({
        colorize: !process.env.NO_COLOR && !!(opts.consoleToStderr ? process.stderr : process.stdout).isTTY,
        destination: opts.consoleToStderr ? 2 : 1,
        ignore: 'pid,hostname,runId,data,event,adapter',
        translateTime: 'HH:MM:ss',
        messageFormat: '{if adapter}[{adapter}] {end}{msg}',
        sync: true,
      }),
    });
  }
  if (opts.filePath) {
    mkdirSync(dirname(opts.filePath), { recursive: true });
    file = createWriteStream(opts.filePath, { flags: 'a' });
    streams.push({ level: 'debug', stream: file });
  }
  if (opts.onLine) {
    const onLine = opts.onLine;
    streams.push({
      level: 'info',
      stream: new Writable({
        write(chunk, _enc, cb) {
          try {
            const o = JSON.parse(chunk.toString());
            onLine({ time: o.time, level: LEVEL_NAMES[o.level] ?? String(o.level), event: o.event ?? 'log', msg: o.msg ?? '', runId: o.runId, adapter: o.adapter, data: o.data });
          } catch {
            /* ignore malformed */
          }
          cb();
        },
      }),
    });
  }
  if (streams.length === 0) streams.push({ level: 'fatal', stream: new Writable({ write: (_c, _e, cb) => cb() }) });

  const log = pino(
    {
      level: 'debug',
      base: opts.base ?? {},
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: { level: (label) => ({ level: label }) },
      hooks: {
        logMethod(args, method) {
          const scrubbed = args.map((a) => (typeof a === 'string' ? scrub(a) : scrubDeep(a)));
          return method.apply(this, scrubbed as Parameters<typeof method>);
        },
      },
      serializers: { err: (e: Error) => scrubDeep(e) },
    },
    pino.multistream(streams, { dedupe: false }),
  );

  const close = () =>
    new Promise<void>((resolve) => {
      if (!file) return resolve();
      file.end(() => resolve());
    });
  return { log, close };
}

/** A logger that discards everything (tests, helpers). */
export function nullLogger(): Logger {
  return pino({ level: 'silent' });
}
