'use strict';

const path = require('path');
const { randomUUID } = require('crypto');

const Database = require('better-sqlite3');

const { loadConfig } = require('./config');
const { initDB, saveMessage } = require('./db');
const { chatCompletions } = require('./http');
const { C, colorize, log, logSection, prettyJson, truncate } = require('./logger');
const { bootMcpServers } = require('./mcp');
const { TokenBudget } = require('./token-budget');
const { bootInternalTools } = require('./tools');

async function run() {
  const { cfg, userPrompt, resumeSessionId } = loadConfig();

  const dbPath = path.resolve(cfg.sqliteDbPath);
  const db = new Database(dbPath);
  initDB(db);

  logSection('Configuration');
  log('INFO', C.cyan, 'model', cfg.model);
  log('INFO', C.cyan, 'baseURL', cfg.baseURL);
  log('INFO', C.yellow, 'maxLoops', String(cfg.maxAgenticLoops));
  log('INFO', C.yellow, 'maxInTok', String(cfg.maxTotalInputTokens));
  log('INFO', C.yellow, 'maxOutTok', String(cfg.maxTotalOutputTokens));
  log('INFO', C.yellow, 'sqliteDbPath', String(cfg.sqliteDbPath));
  log('INFO', C.magenta, 'mcpCount', String(Object.keys(cfg.mcpServers).length));

  const internal = bootInternalTools();
  const mcp = await bootMcpServers(cfg.mcpServers);
  const clients = mcp.clients;
  const toolMap = { ...internal.toolMap, ...mcp.toolMap };
  const tools = [...internal.tools, ...mcp.tools];

  log('INFO', C.cyan, 'builtins', String(internal.tools.length));
  log('INFO', C.cyan, 'allTools', String(tools.length));
  process.stderr.write(
    `${colorize(C.cyan + C.bold, '  Built-in tools')}\n` +
    internal.tools.map((tool) => `    ${colorize(C.yellow, tool.function.name.padEnd(45))} ${colorize(C.dim, tool.function.description || '')}`).join('\n') +
    '\n\n'
  );

  const budget = new TokenBudget(cfg.maxTotalInputTokens, cfg.maxTotalOutputTokens);
  const messages = [];
  let sessionId = resumeSessionId;

  logSection('Conversation');

  if (sessionId) {
    const rows = db.prepare(
      'SELECT role, content, tool_calls, tool_call_id, name FROM messages WHERE session_id = ? ORDER BY id ASC'
    ).all(sessionId);

    if (!rows.length) {
      log('WARN', C.yellow, 'DB', `Session ${sessionId} not found or empty.`);
      process.exit(1);
    }

    for (const row of rows) {
      const message = { role: row.role };
      if (row.content !== null) message.content = row.content;
      if (row.tool_calls !== null) message.tool_calls = JSON.parse(row.tool_calls);
      if (row.tool_call_id !== null) message.tool_call_id = row.tool_call_id;
      if (row.name !== null) message.name = row.name;
      messages.push(message);
    }

    log('INFO', C.blue, 'DB LOAD', `Resumed session ${sessionId} (${messages.length} messages loaded)`);

    if (userPrompt) {
      log('INFO', C.yellow, 'USER', userPrompt);
      const message = { role: 'user', content: userPrompt };
      messages.push(message);
      saveMessage(db, sessionId, message);
    } else {
      log('INFO', C.yellow, 'USER', '(Resumed without new prompt)');
    }
  } else {
    sessionId = randomUUID();
    db.prepare('INSERT INTO sessions (id) VALUES (?)').run(sessionId);
    log('INFO', C.blue, 'DB NEW', `Session ID: ${sessionId}`);

    if (cfg.systemPrompt) {
      const systemMessage = { role: 'system', content: cfg.systemPrompt };
      messages.push(systemMessage);
      saveMessage(db, sessionId, systemMessage);
    }

    log('INFO', C.yellow, 'USER', userPrompt);
    const userMessage = { role: 'user', content: userPrompt };
    messages.push(userMessage);
    saveMessage(db, sessionId, userMessage);
  }

  let finalText = null;
  let loopCount = 0;

  try {
    while (loopCount < cfg.maxAgenticLoops) {
      loopCount += 1;
      logSection(`Round ${loopCount} / ${cfg.maxAgenticLoops}`);

      const requestBody = {
        model: cfg.model,
        messages,
        ...(tools.length ? { tools } : {}),
      };

      log('INFO', C.cyan, 'REQUEST', `messages=${messages.length}  tools=${tools.length}`);

      let response;
      try {
        response = await chatCompletions(cfg.baseURL, cfg.apiKey, requestBody);
      } catch (error) {
        log('ERROR', C.red, 'API ERROR', error.message);
        throw error;
      }

      const metrics = budget.record(response.usage);
      log(
        'INFO',
        C.magenta,
        'TOKENS',
        `round in=${metrics.prompt_tokens} (cache=${metrics.cached_tokens}) out=${metrics.completion_tokens}  cumulative: ${budget.summary()}`
      );
      budget.check();

      db.prepare(
        'INSERT INTO iterations (session_id, loop_index, prompt_tokens, completion_tokens, cached_tokens) VALUES (?, ?, ?, ?, ?)'
      ).run(sessionId, loopCount, metrics.prompt_tokens, metrics.completion_tokens, metrics.cached_tokens);

      const choice = response.choices?.[0];
      if (!choice) {
        throw new Error('No choices in API response');
      }

      const assistantMessage = choice.message;
      const stopReason = choice.finish_reason;
      log('INFO', C.green, 'LLM', `finish_reason=${stopReason}`);

      if (assistantMessage.content) {
        log('INFO', C.green, 'TEXT', truncate(assistantMessage.content, 500));
        finalText = assistantMessage.content;
      }

      const storedAssistantMessage = {
        role: 'assistant',
        content: assistantMessage.content || null,
        tool_calls: assistantMessage.tool_calls,
      };
      messages.push(storedAssistantMessage);
      saveMessage(db, sessionId, storedAssistantMessage);

      const toolCalls = assistantMessage.tool_calls || [];
      if (!toolCalls.length) {
        log('OK', C.green, 'DONE', 'No tool calls; stopping loop.');
        break;
      }

      if (stopReason === 'length') {
        log('WARN', C.yellow, 'WARN', 'finish_reason=length (truncated). Stopping.');
        break;
      }

      log('INFO', C.cyan, 'TOOL CALLS', `${toolCalls.length} call(s) to execute`);

      for (const toolCall of toolCalls) {
        const functionName = toolCall.function?.name ?? '?';
        let args = {};
        try {
          args = JSON.parse(toolCall.function?.arguments || '{}');
        } catch {}

        log('INFO', C.cyan, 'TOOL CALL', `${colorize(C.bold, functionName)}  id=${toolCall.id}`);
        process.stderr.write(`${colorize(C.dim, '   args:')}\n${prettyJson(args)}\n`);

        const binding = toolMap[functionName];
        let resultText;

        if (!binding) {
          resultText = `Error: no handler found for tool "${functionName}"`;
          log('ERROR', C.red, 'TOOL ERROR', resultText);
        } else {
          const startedAt = Date.now();

          try {
            resultText = await binding.execute(args);
            log(
              'OK',
              C.green,
              'TOOL RESULT',
              `${functionName}  (${Date.now() - startedAt}ms)\n${colorize(C.dim, '   ->')} ${truncate(resultText, 400)}`
            );
          } catch (error) {
            resultText = `Error: ${error.message}`;
            log('ERROR', C.red, 'TOOL ERROR', `${functionName}: ${error.message}`);
          }
        }

        const toolMessage = {
          role: 'tool',
          tool_call_id: toolCall.id,
          content: resultText,
          name: functionName,
        };
        messages.push(toolMessage);
        saveMessage(db, sessionId, toolMessage);
      }

      if (loopCount >= cfg.maxAgenticLoops) {
        log('ERROR', C.red, 'ABORT', `Max loops (${cfg.maxAgenticLoops}) reached with pending tool calls.`);
        break;
      }
    }
  } finally {
    for (const [name, client] of Object.entries(clients)) {
      try {
        await client.close();
      } catch {}
      log('INFO', C.dim, `MCP/${name}`, 'closed');
    }

    db.close();
  }

  logSection(`Finished - Session: ${sessionId} - ${loopCount} round(s) - ${budget.summary()}. Use --resume ${sessionId} to resume this session.`);
  process.stdout.write(`\n${finalText ?? '[No text response generated]'}\n`);
}

run().catch((error) => {
  process.stderr.write(`${error.stack || error.message}\n`);
  process.exit(1);
});
