/** TTY implementation of SetupIO: readline questions, numbered select, hidden secret input. */
import * as readline from 'node:readline/promises';
import type { SetupIO } from './setup';

function readSecret(prompt: string): Promise<string> {
  const input = process.stdin;
  const output = process.stdout;
  return new Promise((resolve, reject) => {
    output.write(prompt);
    let buf = '';
    let finished = false;
    let escState: 'none' | 'esc' | 'csi' | 'ss3' = 'none';
    const wasRaw = input.isRaw;
    input.setRawMode?.(true);
    input.setEncoding('utf8');
    input.resume();
    const finish = () => {
      if (finished) return;
      finished = true;
      input.off('data', onData);
      input.off('end', onEof);
      input.off('close', onEof);
      input.setRawMode?.(wasRaw ?? false);
      input.pause();
      output.write('\n');
    };
    const onEof = () => {
      finish();
      reject(new Error('setup aborted'));
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (escState === 'esc') {
          if (ch === '[') escState = 'csi';
          else if (ch === 'O') escState = 'ss3';
          else escState = 'none';
          continue;
        }
        if (escState === 'csi') {
          // CSI parameters are 0x30-0x3F, intermediates 0x20-0x2F, final byte 0x40-0x7E.
          const code = ch.charCodeAt(0);
          if (code >= 0x40 && code <= 0x7e) escState = 'none';
          continue;
        }
        if (escState === 'ss3') {
          escState = 'none';
          continue;
        }
        if (ch === '\x1b') {
          escState = 'esc';
          continue;
        }
        if (ch === '\r' || ch === '\n') {
          finish();
          resolve(buf);
          return;
        }
        if (ch === '\u0003') {
          finish();
          reject(new Error('setup aborted'));
          return;
        }
        if (ch === '\u0004') {
          finish();
          if (buf.length > 0) resolve(buf);
          else reject(new Error('setup aborted'));
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          buf = Array.from(buf).slice(0, -1).join('');
        } else if (ch >= ' ') {
          buf += ch;
        }
      }
    };
    input.on('data', onData);
    input.once('end', onEof);
    input.once('close', onEof);
  });
}

async function question(prompt: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(prompt);
  } finally {
    rl.close();
  }
}

export function createTtyIO(cwd: string, vaultDir?: string): SetupIO {
  return {
    cwd,
    hasUI: Boolean(process.stdin.isTTY),
    vaultDir,
    async input(title, placeholder, opts) {
      const prompt = `${title}${placeholder ? ` [${placeholder}]` : ''}: `;
      return opts?.secret ? readSecret(prompt) : question(prompt);
    },
    async select(title, options) {
      process.stdout.write(`${title}\n`);
      options.forEach((o, i) => process.stdout.write(`  ${i + 1}) ${o}\n`));
      const n = Number.parseInt(await question(`Choose 1-${options.length}: `), 10);
      return Number.isInteger(n) && n >= 1 && n <= options.length ? options[n - 1] : undefined;
    },
    notify(message, type) {
      (type === 'error' ? process.stderr : process.stdout).write(`${message}\n`);
    },
  };
}
