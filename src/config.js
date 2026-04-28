'use strict';

const fs = require('fs');
const path = require('path');

const { C, die, log } = require('./logger');

function loadConfig() {
  const argv = process.argv.slice(2);
  let configPath = path.resolve('./config.json');
  let resumeSessionId = null;
  const promptTokens = [];

  for (let index = 0; index < argv.length; index += 1) {
    if ((argv[index] === '--config' || argv[index] === '-c') && argv[index + 1]) {
      configPath = path.resolve(argv[index + 1]);
      index += 1;
    } else if (argv[index] === '--resume' && argv[index + 1]) {
      resumeSessionId = argv[index + 1];
      index += 1;
    } else {
      promptTokens.push(argv[index]);
    }
  }

  let fileConfig = {};
  if (fs.existsSync(configPath)) {
    try {
      fileConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (error) {
      die(`Cannot parse config file: ${error.message}`);
    }
    log('INFO', C.dim, 'CONFIG', `Loaded ${configPath}`);
  } else {
    log('WARN', C.yellow, 'CONFIG', `${configPath} not found; using env vars / defaults`);
  }

  const cfg = {
    model: fileConfig.model || process.env.MODEL || 'gpt-4o',
    baseURL: (fileConfig.baseURL || process.env.BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, ''),
    apiKey: fileConfig.apiKey || process.env.OPENAI_API_KEY || process.env.API_KEY || '',
    maxAgenticLoops: Number(fileConfig.maxAgenticLoops ?? process.env.MAX_AGENTIC_LOOPS ?? 20),
    maxTotalInputTokens: Number(fileConfig.maxTotalInputTokens ?? process.env.MAX_TOTAL_INPUT_TOKENS ?? 500000),
    maxTotalOutputTokens: Number(fileConfig.maxTotalOutputTokens ?? process.env.MAX_TOTAL_OUTPUT_TOKENS ?? 200000),
    sqliteDbPath: fileConfig.sqliteDbPath || process.env.SQLITE_DB_PATH || './agentic-loop.db',
    systemPrompt: fileConfig.systemPrompt || process.env.SYSTEM_PROMPT || null,
    mcpServers: fileConfig.mcpServers || fileConfig.mcpServer || {},
  };

  if (!cfg.apiKey) {
    die('No API key. Set "apiKey" in config.json or API_KEY env var.');
  }

  const userPrompt = promptTokens.join(' ').trim();
  if (!userPrompt && !resumeSessionId) {
    process.stderr.write('Usage: node index.js [--config path] [--resume session_id] "your prompt"\n');
    process.exit(1);
  }

  return { cfg, userPrompt, resumeSessionId };
}

module.exports = { loadConfig };
