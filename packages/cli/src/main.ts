import { main } from './cli';

const argv = process.argv.slice(2);
main(argv)
  .then((code) => {
    // The daemon resolves only after shutdown; exit explicitly so no stray handle keeps it alive.
    if (argv.includes('daemon')) process.exit(code);
    process.exitCode = code;
  })
  .catch((err) => {
    process.stderr.write(`atpsync: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
