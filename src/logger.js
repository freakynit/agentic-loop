'use strict';

const C = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  yellow: '\x1b[33m',
  green: '\x1b[32m',
  red: '\x1b[31m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
};

const isTTY = process.stderr.isTTY;

function colorize(code, text) {
  return isTTY ? `${code}${text}${C.reset}` : text;
}

function timestamp() {
  return new Date().toISOString().replace('T', ' ').slice(0, 23);
}

function log(level, color, label, message) {
  process.stderr.write(
    `${colorize(C.dim, `[${timestamp()}]`)} ${colorize(color + C.bold, `${level} ${label.padEnd(14)}`)} ${message}\n`
  );
}

function logSection(title) {
  const line = '-'.repeat(70);
  process.stderr.write(`\n${colorize(C.blue, line)}\n${colorize(C.blue + C.bold, `  ${title}`)}\n${colorize(C.blue, line)}\n\n`);
}

function prettyJson(value) {
  try {
    return JSON.stringify(value, null, 2).split('\n').map((line) => `    ${line}`).join('\n');
  } catch {
    return `    ${String(value)}`;
  }
}

function truncate(value, limit) {
  if (value === null || value === undefined) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length <= limit ? text : `${text.slice(0, limit)}... (+${text.length - limit} chars)`;
}

function die(message) {
  log('FATAL', C.red, 'FATAL', message);
  process.exit(1);
}

module.exports = {
  C,
  colorize,
  log,
  logSection,
  prettyJson,
  truncate,
  die,
};
