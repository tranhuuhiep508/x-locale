#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { Command, CommanderError, Option } from 'commander';
import { loadConfig, reviewBase } from './config.js';
import { init } from './init.js';
import { push, pull, sync, status, doctor } from './operations.js';
import { withLock } from './workspace.js';
import { CliError, context, fail, json, line, result } from './output.js';
import type { Overrides, PushOptions } from './types.js';

const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const versionText = 'x-locale-cli ' + version + ' (Node.js ' + process.version + ')';
const program = new Command()
  .name('loc')
  .description('Sync translations with x-locale. Push saves drafts and never publishes.')
  .exitOverride()
  .allowExcessArguments(false)
  .addHelpCommand(false)
  .option('--json', 'Emit one JSON result with detailed exit codes')
  .option(
    '--detailed-exit-codes',
    'Distinguish differences, configuration, network and unsafe operations',
  )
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
function stage(cmd: Command) {
  return cmd.addOption(
    new Option('--stage <stage>', 'Draft working copy or published snapshot').choices([
      'draft',
      'public',
    ]),
  );
}
function layout(cmd: Command) {
  return cmd.addOption(new Option('--layout <layout>', 'File layout').choices(['flat', 'modular']));
}

function outputDirectory(value: string) {
  if (!value.trim() || value.startsWith('-'))
    throw new CliError(2, 'Expected a path for --output-dir. Use ./ for names starting with a dash.');
  return value;
}

command('version', 'Show Node CLI and runtime versions').action(() => {
  Object.assign(result, { command: 'version', version, runtime: process.version });
  line(versionText);
});
stage(layout(command('init', 'Connect this directory to a project. Run without flags for the wizard.')))
  .option('-k, --api-key <key>', 'Project API key (or X_LOCALE_API_KEY)')
  .option('-u, --api-url <url>', 'Server base URL')
  .option('--web-url <url>', 'Web app URL for review links')
  .option('-o, --output-dir <dir>', 'Directory for locale files', outputDirectory)
  .option('--base-language <locale>', 'Must match the project base language')
  .option('-y, --yes', 'Skip prompts and update existing config')
  .action(async (opts) => {
    result.command = 'init';
    await init(opts);
  });

const commands = {
  push: 'Upload base-language changes to the draft',
  pull: 'Replace selected locale files with a stage export',
  sync: 'Push drafts then pull. Public sync downloads targets only',
  status: 'Compare base-language strings by default',
  diff: 'Show previous, local and remote text for differences',
  doctor: 'Check configuration, server and workspace without making changes',
  config: 'Show effective configuration without secrets',
};
for (const [name, description] of Object.entries(commands)) {
  const cmd = layout(command(name, description)).option(
    '--output-dir <dir>',
    'Override locale directory',
    outputDirectory,
  );
  if (name !== 'push') stage(cmd).option('--locales <list>', 'Comma-separated locale codes');
  if (name === 'push')
    cmd.option('--full', 'Compare all source keys with the live draft (now the default)');
  if (name === 'push' || name === 'sync')
    cmd.addHelpText(
      'after',
      [
        '',
        'New keys upload automatically. Review edits and unverified differences separately.',
        'Choose a for all, 1,3-5 for individual keys, Enter to skip or q to cancel.',
        'For each conflict choose l to upload local text or Enter to defer.',
        'Confirm selected overwrites once. Blocked keys and deferred conflicts return a nonzero exit code.',
        ...(name === 'sync'
          ? ['Unresolved source keys limit the download to target locales.']
          : []),
      ].join('\n'),
    );
  if (name === 'status' || name === 'diff')
    cmd.addOption(new Option('--all', 'Compare all configured locales').conflicts('locales'));
  if (name === 'pull' || name === 'sync')
    cmd.option('--targets-only', 'Exclude base-language files from the download');
  const writes = ['push', 'pull', 'sync'].includes(name);
  if (writes)
    cmd
      .option('--dry-run', 'Preview without changing translations or local state')
      .option('--force', name === 'push'
        ? 'Deprecated. Uploads still require interactive confirmation'
        : 'Accept local file overwrites during download only');
  cmd.action(async (opts: Overrides & PushOptions) => {
    result.command = name;
    const config = loadConfig(opts);
    if (name === 'push') config.stage = 'draft';
    context(config);
    if (name === 'config') {
      const { api_key, ...safe } = config;
      result.config = {
        ...safe,
        web_url: reviewBase(config),
        api_key: api_key ? '[redacted]' : 'missing',
      };
      line(JSON.stringify(result.config, null, 2));
      return;
    }
    if (!config.api_key)
      throw new CliError(3, 'API key is required. Set X_LOCALE_API_KEY or run loc init.');
    if (writes) result.dry_run = !!opts.dryRun;
    if (name !== 'status' && name !== 'diff')
      line('x-locale / ' + config.project + ' · ' + config.stage);
    const run = async () => {
      switch (name) {
        case 'push':
          return push(config, opts);
        case 'pull':
          return pull(config, opts);
        case 'sync':
          return sync(config, opts);
        case 'doctor':
          return doctor(config);
        default:
          return status(config, opts, name === 'diff');
      }
    };
    if (writes && !opts.dryRun) await withLock(run);
    else await run();
  });
}

try {
  await program.parseAsync();
} catch (error) {
  if (error instanceof CommanderError) {
    if (error.code === 'commander.version')
      Object.assign(result, { command: 'version', version, runtime: process.version });
    if (error.exitCode) {
      const text = error.code === 'commander.help' ? program.helpInformation().trimEnd() : error.message;
      fail(new CliError(2, text));
    }
  } else fail(error);
}
if (json) console.log(JSON.stringify(result));
