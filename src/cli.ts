import { createGateway, loadConfig } from './server/index.js';
import { Ledger } from './ledger/ledger.js';
import { Scrubber } from './privacy/scrubber.js';

function usage(): string {
  return 'Usage: aegis <start|check|audit|export> [jsonl|csv]';
}
export async function runCli(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const command = args[0];
  if (!command || !['start', 'check', 'audit', 'export'].includes(command)) {
    process.stderr.write(`${usage()}\n`);
    return 2;
  }
  const configPath = env.AEGIS_CONFIG ?? './config.json';
  try {
    const config = await loadConfig(configPath);
    if (command === 'check') {
      process.stdout.write(
        JSON.stringify({ ok: true, routes: config.routes.length, ledgerPath: config.ledgerPath }) +
          '\n',
      );
      return 0;
    }
    if (command === 'audit') {
      const scrubber = new Scrubber();
      process.stdout.write(
        JSON.stringify({
          mode: 'local',
          configuredRoutes: config.routes.length,
          redactionsInProcess: scrubber.redactions.length,
        }) + '\n',
      );
      return 0;
    }
    const ledger = new Ledger({ path: config.ledgerPath });
    await ledger.load();
    if (command === 'export') {
      const format = args[1] ?? 'jsonl';
      if (format !== 'jsonl' && format !== 'csv') {
        process.stderr.write('Export format must be jsonl or csv\n');
        return 2;
      }
      process.stdout.write(format === 'csv' ? ledger.exportCsv() : ledger.exportJsonl());
      return 0;
    }
    const gateway = createGateway({
      ...config,
      ...(env.AEGIS_UI_DIR ? { uiDir: env.AEGIS_UI_DIR } : {}),
    });
    const port = Number(env.AEGIS_PORT ?? '8787');
    if (!Number.isInteger(port) || port < 0 || port > 65535)
      throw new Error('AEGIS_PORT must be an integer from 0 to 65535');
    await gateway.listen(port, env.AEGIS_HOST ?? '127.0.0.1');
    process.stdout.write(`AegisGateway listening on ${env.AEGIS_HOST ?? '127.0.0.1'}:${port}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(
      `aegis: ${error instanceof Error ? error.message : 'operation failed'}\n`,
    );
    return 1;
  }
}
if (process.argv[1]?.endsWith('/cli.js') || process.argv[1]?.endsWith('\\\\cli.js'))
  void runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
