#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildUsageReport, formatUsageReportText, listLedgerFiles } from '../usage-ledger.mjs';

const MAX_ROTATED_LIMIT = 1000;
const MAX_WINDOW_MS = 365 * 24 * 60 * 60 * 1000;

const HELP_TEXT = `Usage: node scripts/usage-report.mjs --ledger <path> [options]

Options:
  --ledger <path>       Path to the JSONL usage ledger file (required)
  --format <text|json>  Output format: text (default) or json
  --since <iso>         Include events at or after ISO-8601 timestamp
  --until <iso>         Include events at or before ISO-8601 timestamp
  --window-ms <ms>      Relative lookback window in milliseconds (<= 365d)
  --bucket-ms <ms>      Time bucket size in milliseconds (>= 1000, default: 3600000)
  --model <name>        Filter by exact model name
  --routine <name>      Filter by exact routine name
  --max-rotated <n>     Max rotated files to scan (0..1000, default: 5)
  --pricing <path>      Optional JSON file with caller-supplied pricing table
  --budgets <path>      Optional JSON file with observational budget rules
  -h, --help            Show this help message
`;

function parseIntArg(value, flag, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (!/^\d+$/.test(value)) {
    throw new RangeError(`${flag} must be a non-negative integer`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new RangeError(`${flag} must be a safe integer between ${min} and ${max}`);
  }
  return parsed;
}

export function parseCliArgs(argv) {
  const opts = {
    ledger: null,
    format: 'text',
    since: null,
    until: null,
    windowMs: null,
    bucketMs: null,
    model: null,
    routine: null,
    maxRotated: null,
    pricingPath: null,
    budgetsPath: null,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
      continue;
    }
    const nextValue = () => {
      if (i + 1 >= argv.length) {
        throw new TypeError(`Missing value for ${arg}`);
      }
      const val = argv[i + 1];
      if (!val || val.startsWith('--') || val === '-h') {
        throw new TypeError(`Missing value for ${arg}`);
      }
      i += 1;
      return val;
    };

    switch (arg) {
      case '--ledger':
        opts.ledger = nextValue();
        break;
      case '--format': {
        const fmt = nextValue().toLowerCase();
        if (fmt !== 'text' && fmt !== 'json') {
          throw new RangeError('--format must be "text" or "json"');
        }
        opts.format = fmt;
        break;
      }
      case '--since':
        opts.since = nextValue();
        break;
      case '--until':
        opts.until = nextValue();
        break;
      case '--window-ms':
        opts.windowMs = parseIntArg(nextValue(), '--window-ms', { min: 0, max: MAX_WINDOW_MS });
        break;
      case '--bucket-ms':
        opts.bucketMs = parseIntArg(nextValue(), '--bucket-ms', { min: 1000, max: MAX_WINDOW_MS });
        break;
      case '--model':
        opts.model = nextValue();
        break;
      case '--routine':
        opts.routine = nextValue();
        break;
      case '--max-rotated':
        opts.maxRotated = parseIntArg(nextValue(), '--max-rotated', { min: 0, max: MAX_ROTATED_LIMIT });
        break;
      case '--pricing':
        opts.pricingPath = nextValue();
        break;
      case '--budgets':
        opts.budgetsPath = nextValue();
        break;
      default:
        throw new TypeError(`Unknown argument: ${arg}`);
    }
  }

  return opts;
}

function loadJsonFile(filePath, label) {
  const resolved = path.resolve(filePath);
  const raw = fs.readFileSync(resolved, 'utf8');
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new SyntaxError(`Invalid JSON in ${label} file (${resolved}): ${err.message}`);
  }
}

export function runUsageReportCli(argv, io = { stdout: process.stdout, stderr: process.stderr }) {
  try {
    const opts = parseCliArgs(argv);
    if (opts.help) {
      io.stdout.write(HELP_TEXT);
      return 0;
    }
    if (!opts.ledger) {
      io.stderr.write('Error: --ledger <path> is required. Use --help for usage.\n');
      return 1;
    }

    const resolvedLedger = path.resolve(opts.ledger);
    const existingFiles = listLedgerFiles(resolvedLedger, opts.maxRotated ?? undefined);
    if (existingFiles.length === 0) {
      io.stderr.write(`Error: Ledger file not found: ${resolvedLedger}\n`);
      return 1;
    }

    const pricingTable = opts.pricingPath ? loadJsonFile(opts.pricingPath, 'pricing') : null;
    const budgets = opts.budgetsPath ? loadJsonFile(opts.budgetsPath, 'budgets') : {};

    const report = buildUsageReport(resolvedLedger, {
      bucketMs: opts.bucketMs ?? undefined,
      windowMs: opts.windowMs ?? undefined,
      since: opts.since ?? undefined,
      until: opts.until ?? undefined,
      pricingTable,
      budgets,
      readOptions: {
        maxRotatedFiles: opts.maxRotated ?? undefined,
        model: opts.model ?? undefined,
        routine: opts.routine ?? undefined,
      },
    });

    if (opts.format === 'json') {
      io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      io.stdout.write(`${formatUsageReportText(report)}\n`);
    }
    return 0;
  } catch (err) {
    io.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  process.exitCode = runUsageReportCli(process.argv.slice(2));
}
