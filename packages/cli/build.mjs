import { chmodSync, readFileSync } from 'node:fs';
import esbuild from 'esbuild';

const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

await esbuild.build({
  entryPoints: ['src/main.ts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  outfile: 'dist/atpsync.cjs',
  banner: { js: '#!/usr/bin/env node' },
  define: { __ATPSYNC_VERSION__: JSON.stringify(version) },
  logLevel: 'info',
});

chmodSync('dist/atpsync.cjs', 0o755);
