#!/usr/bin/env node
import { message, type Config, type Overrides, type PushOptions } from './types.js';
import { Command, CommanderError, Option } from 'commander';
import { loadConfig } from './config.js';
import { init } from './init.js';
import { push, pull, status } from './operations.js';
import { withLock } from './workspace.js';

const program = new Command()
  .name('loc')
  .description('x-locale CLI — sync translations with your x-locale server')
  .exitOverride()
  .addHelpCommand(false);

function options(cmd: Command) {
  return cmd
    .allowExcessArguments(false)
    .addOption(new Option('--layout <layout>', 'File layout').choices(['flat', 'modular']))
    .addOption(new Option('--stage <stage>', 'Pull stage').choices(['draft', 'public']));
}

options(
  program
    .command('init')
    .description('Connect this directory to a project. Run without flags for the interactive wizard.'),
)
  .option('-k, --api-key <key>', 'Project API key (or X_LOCALE_API_KEY)')
  .option('-u, --api-url <url>', 'Server base URL')
  .option('--web-url <url>', 'Web app URL for review links')
  .option('-o, --output-dir <dir>', 'Directory for locale files')
  .option('--base-language <locale>', 'Must match the project base language')
  .option('-y, --yes', 'Skip prompts and overwrite existing config')
  .action(init);

type Options = Overrides & PushOptions;
function command(
  name: string,
  description: string,
  action: (config: Config, opts: Options) => Promise<unknown>,
) {
  return options(program.command(name).description(description))
    .option('--output-dir <dir>', 'Override output directory')
    .option('--locales <list>', 'Comma-separated locale list')
    .action(async (opts: Options) => {
      const config = loadConfig(opts);
      const run = () => action(config, opts);
      if (name === 'status' || opts.dryRun) await run();
      else await withLock(run);
    });
}

command('push', 'Push base-language source strings to x-locale', push)
  .option('--dry-run', 'Preview changes without applying')
  .option('--full', 'Push the entire source catalog');
command('pull', 'Replace local translations with the stage export', (config) => pull(config));
command('sync', 'Push then pull translations', async (config) => {
  console.log('Sync  ' + config.layout + ' · ' + config.stage);
  await push(config);
  const snapshot = await pull(config);
  await status(config, snapshot);
});
command('status', 'Compare local files with x-locale', (config) => status(config));

try {
  await program.parseAsync();
} catch (error) {
  if (error instanceof CommanderError) process.exitCode = error.exitCode ? 2 : 0;
  else {
    console.error(message(error));
    process.exitCode = 1;
  }
}
