'use strict';

const http = require('http');
const https = require('https');

function parseResponseBody(raw) {
  const trimmed = raw.trim();

  if (trimmed[0] === '{' || trimmed[0] === '[') {
    return JSON.parse(trimmed);
  }

  const dataLines = [];
  for (const line of trimmed.split('\n')) {
    if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trim());
    }
  }

  if (dataLines.length > 0) {
    return JSON.parse(dataLines.join(''));
  }

  throw new Error(`Unrecognized response format: ${trimmed.slice(0, 200)}`);
}

function httpPost(url, headers, bodyObj) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(bodyObj);
    const lib = url.startsWith('https') ? https : http;
    const parsedUrl = new URL(url);

    const req = lib.request({
      hostname: parsedUrl.hostname,
      port: parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80),
      path: parsedUrl.pathname + parsedUrl.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode < 200 || res.statusCode >= 300) {
          reject(new Error(`HTTP ${res.statusCode} from ${url}: ${raw.slice(0, 300)}`));
          return;
        }

        try {
          resolve({ body: parseResponseBody(raw), raw, headers: res.headers });
        } catch {
          reject(new Error(`Parse error from ${url}: ${raw.slice(0, 300)}`));
        }
      });
    });

    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

function httpGet(url, headers) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https') ? https : http;
    const parsedUrl = new URL(url);

    const req = lib.request({
      hostname: parsedUrl.hostname,
      port: parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80),
      path: parsedUrl.pathname + parsedUrl.search,
      method: 'GET',
      headers: headers || {},
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          raw: Buffer.concat(chunks).toString('utf8'),
          statusCode: res.statusCode,
          headers: res.headers,
        });
      });
    });

    req.on('error', reject);
    req.end();
  });
}

async function chatCompletions(baseURL, apiKey, body) {
  const { body: response } = await httpPost(
    `${baseURL}/chat/completions`,
    { Authorization: `Bearer ${apiKey}` },
    body
  );

  if (response.error) {
    throw new Error(`API error: ${JSON.stringify(response.error)}`);
  }

  return response;
}

module.exports = {
  httpGet,
  httpPost,
  chatCompletions,
};
