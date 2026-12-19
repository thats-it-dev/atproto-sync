/** Append-only daemon log with a single size-based rollover (daemon.log → daemon.log.1). */
import { appendFileSync, chmodSync, mkdirSync, renameSync, statSync } from 'node:fs';
import * as path from 'node:path';

export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  rotateIfNeeded?(): void;
}

export function createFileLogger(
  file: string,
  opts: { mirror?: { write(s: string): unknown } | null; maxBytes?: number } = {}
): Required<Logger> {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const maxBytes = opts.maxBytes ?? 5 * 1024 * 1024;
  let writtenBytes = 0;
  try {
    writtenBytes = statSync(file).size;
  } catch {
    writtenBytes = 0;
  }
  const rotateIfNeeded = () => {
    try {
      const size = statSync(file).size;
      if (size > maxBytes) {
        renameSync(file, `${file}.1`);
        writtenBytes = 0;
      } else {
        writtenBytes = size;
      }
    } catch {
      writtenBytes = 0;
    }
  };
  const write = (level: string, message: string) => {
    const line = `${new Date().toISOString()} ${level} ${message}\n`;
    try {
      const created = writtenBytes === 0;
      appendFileSync(file, line, { mode: 0o600 });
      if (created) {
        try {
          chmodSync(file, 0o600);
        } catch {
          // ignore
        }
      }
      writtenBytes += Buffer.byteLength(line, 'utf8');
      if (writtenBytes > maxBytes) rotateIfNeeded();
    } catch {
      // Logging must never take the daemon down.
    }
    opts.mirror?.write(line);
  };
  return {
    info: (m) => write('INFO', m),
    warn: (m) => write('WARN', m),
    error: (m) => write('ERROR', m),
    rotateIfNeeded,
  };
}
