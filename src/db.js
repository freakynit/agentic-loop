'use strict';

function initDB(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT,
      role TEXT,
      content TEXT,
      tool_calls TEXT,
      tool_call_id TEXT,
      name TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(session_id) REFERENCES sessions(id)
    );
    CREATE TABLE IF NOT EXISTS iterations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT,
      loop_index INTEGER,
      prompt_tokens INTEGER,
      completion_tokens INTEGER,
      cached_tokens INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(session_id) REFERENCES sessions(id)
    );
  `);
}

function saveMessage(db, sessionId, message) {
  const statement = db.prepare(
    'INSERT INTO messages (session_id, role, content, tool_calls, tool_call_id, name) VALUES (?, ?, ?, ?, ?, ?)'
  );

  statement.run(
    sessionId,
    message.role,
    message.content !== undefined && message.content !== null
      ? (typeof message.content === 'object' ? JSON.stringify(message.content) : message.content)
      : null,
    message.tool_calls ? JSON.stringify(message.tool_calls) : null,
    message.tool_call_id || null,
    message.name || null
  );
}

module.exports = {
  initDB,
  saveMessage,
};
