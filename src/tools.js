'use strict';

const fs = require('fs');
const path = require('path');

function internalToOpenAITool(tool) {
  return {
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description || '',
      parameters: tool.parameters || { type: 'object', properties: {}, required: [] },
    },
  };
}

function getInternalTools() {
  return [
    {
      name: 'get_current_time',
      description: 'Return the current server time in ISO 8601 format.',
      parameters: { type: 'object', properties: {}, required: [] },
      handler: async () => new Date().toISOString(),
    },
    {
      name: 'read_text_file',
      description: 'Read a UTF-8 text file from local disk using an absolute or relative path.',
      parameters: {
        type: 'object',
        properties: {
          filePath: {
            type: 'string',
            description: 'Absolute or relative path to the text file to read',
          },
        },
        required: ['filePath'],
      },
      handler: async (args) => {
        const rawPath = String(args?.filePath || '').trim();
        if (!rawPath) {
          throw new Error('filePath is required');
        }

        const resolvedPath = path.resolve(rawPath);
        if (!fs.existsSync(resolvedPath)) {
          throw new Error(`File not found: ${resolvedPath}`);
        }

        const stat = fs.statSync(resolvedPath);
        if (!stat.isFile()) {
          throw new Error(`Not a file: ${resolvedPath}`);
        }

        return fs.readFileSync(resolvedPath, 'utf8');
      },
    },
  ];
}

function bootInternalTools() {
  const toolMap = {};
  const tools = [];

  for (const tool of getInternalTools()) {
    tools.push(internalToOpenAITool(tool));
    toolMap[tool.name] = {
      kind: 'internal',
      description: tool.description || '',
      execute: tool.handler,
    };
  }

  return { toolMap, tools };
}

module.exports = {
  bootInternalTools,
};
