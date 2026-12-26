#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { Command, CommanderError } from 'commander';
import { loadConfig } from './config.js';
import { init } from './init.js';
import { push, pull } from './operations.js';
import { withLock } from './workspace.js';
import { CliError, context, fail, json, line, result } from './output.js';
import type { Options } from './types.js';

const version = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version;
const versionText = 'x-locale-cli ' + version + ' (Node.js ' + process.version + ')';
const program = new Command()
  .name('loc')
  .description('Sync translations with x-locale. Push saves drafts and never publishes.')
  .exitOverride()
  .allowExcessArguments(false)
  .addHelpCommand(false)
  .option('--json', 'Emit one JSON result with detailed exit codes')
  .option('--detailed-exit-codes', 'Distinguish configuration, network and unsafe operations')
  .option('--quiet', 'Suppress routine output')
  .option('--verbose', 'Show timings and all changed keys')
  .option('--no-color', 'Disable terminal colors')
  .version(versionText)
  .configureOutput({
    writeErr: () => {},
    writeOut: (text) => {
      if (!json) process.stdout.write(text);
      else result.output = text.trim();
    },
  });

function command(name: string, description: string) {
  return program
    .command(name)
    .description(description)
    .allowExcessArguments(false)
    .configureHelp({ showGlobalOptions: true });
}
function outputDirectory(value: string) {
  if (!value.trim() || value.startsWith('-'))
    throw new CliError(
      2,
      'Expected a path for --output-dir. Use ./ for names starting with a dash.',
    );
  return value;
}

command('init', 'Connect this directory to a project')
  .option('-k, --api-key <key>', 'Project API key (or X_LOCALE_API_KEY)')
  .option('-u, --api-url <url>', 'Server base URL')
  .option('--web-url <url>', 'Web app URL for review links')
  .option('-o, --output-dir <dir>', 'Directory for locale files', outputDirectory)
  .option('-y, --yes', 'Skip prompts and update existing config')
  .action(async (opts) => {
    result.command = 'init';
    await init(opts);
  });

for (const [name, description] of [
  ['push', 'Upload new source strings as drafts (use --overwrite to update existing)'],
  ['pull', 'Download draft source and all translations'],
]) {
  const cmd = command(name, description)
    .option('--output-dir <dir>', 'Override locale directory', outputDirectory)
    .option('--dry-run', 'Preview without changing translations or local state')
    .option(
      '--force',
      name === 'push' ? 'Skip confirmation when used with --overwrite' : 'Replace local edits',
    );
  if (name === 'push')
    cmd.option(
      '--overwrite',
      'Also overwrite existing remote draft strings whose local text differs',
    );
  if (name === 'pull') cmd.option('--publish', 'Download the published snapshot for all languages');
  cmd.action(async (opts: Options) => {
    result.command = name;
    if (name === 'push' && opts.force && !opts.overwrite)
      throw new CliError(
        2,
        '--force on push requires --overwrite. Plain loc push only creates new keys.',
      );
    const config = loadConfig(opts, name === 'pull');
    context(config);
    if (!config.api_key)
      throw new CliError(3, 'API key is required. Set X_LOCALE_API_KEY or run loc init.');
    result.dry_run = !!opts.dryRun;
    line('x-locale / ' + config.project + ' · ' + config.stage);
    const run = () => (name === 'push' ? push(config, opts) : pull(config, opts));
    if (opts.dryRun) await run();
    else await withLock(run);
  });
}

function migrationHint(error: CommanderError) {
  const token = error.message.match(/unknown (?:command|option) '([^'=]+)/)?.[1];
  switch (token) {
    case 'sync':
      return 'Run loc push and loc pull separately.';
    case 'status':
    case 'diff':
      return 'Use loc push --dry-run or loc pull --dry-run.';
    case 'doctor':
    case 'config':
      return 'Use loc init to check your connection.';
    case 'version':
      return 'Use loc --version.';
    case '--stage':
      return 'Use loc pull for drafts or loc pull --publish for published files.';
    case '--locales':
    case '--targets-only':
    case '--all':
      return 'Pull includes source and all target languages.';
    case '--layout':
    case '--base-language':
      return 'Run loc init to discover project settings.';
    case '--full':
      return 'Plain loc push creates new keys only. Use --overwrite to also update existing strings.';
    default:
      return '';
  }
}

try {
  await program.parseAsync();
} catch (error) {
  if (error instanceof CommanderError) {
    if (error.code === 'commander.version')
      Object.assign(result, { command: 'version', version, runtime: process.version });
    if (error.exitCode) {
      const text =
        error.code === 'commander.help' ? program.helpInformation().trimEnd() : error.message;
      const hint = migrationHint(error);
      fail(new CliError(2, hint ? text + '\n' + hint : text));
    }
  } else fail(error);
}
if (json) console.log(JSON.stringify(result));
