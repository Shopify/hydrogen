/**
 * This file is the entry point for the cookbook CLI.
 */
import yargs from 'yargs/yargs';
import * as commands from './commands';

// `pnpm run cookbook -- validate` passes the `--` through. yargs then reads
// `validate` as a positional argument, runs no command, and exits 0, so drop
// the separator before yargs sees it.
const args = process.argv.slice(2);
if (args[0] === '--') args.shift();

const cli = yargs(args)
  .command(commands.affectedRecipes)
  .command(commands.generate)
  .command(commands.render)
  .command(commands.apply)
  .command(commands.validate)
  .command(commands.regenerate)
  .command(commands.skeletonFiles)
  .command(commands.update)
  .command(commands.schema);

cli.showHelpOnFail(true).demandCommand().strictCommands().help().argv;
