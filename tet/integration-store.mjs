// SPDX-License-Identifier: MPL-2.0
// The one form of an address that rules and sending without a card compare. Only plain ASCII addresses have one, so a
// lookalike letter or an invisible character never passes for somebody the person allowed.
export function addressOf(email) {
  return typeof email === "string" && /^[\w.!#$%&'*+/=?^`{|}~-]+@[A-Za-z0-9.-]+$/.test(email) ? email.toLowerCase() : null;
}

// The home is the only writer. Changing a connection, its secrets and outstanding sign-ins is one SQLite write.
export function createIntegrationStore(db, now = Date.now) {
  db.exec(`CREATE TABLE IF NOT EXISTS tet_integration_state (
    integration TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(integration, key)
  );
  CREATE TABLE IF NOT EXISTS tet_integrations (
    id TEXT PRIMARY KEY, entry TEXT NOT NULL, setup INTEGER NOT NULL, generation INTEGER NOT NULL, updatedAt INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS tet_integration_secrets (
    integration TEXT NOT NULL, field TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(integration, field)
  );
  CREATE TABLE IF NOT EXISTS tet_integration_clients (
    issuer TEXT NOT NULL, redirectUri TEXT NOT NULL, scope TEXT NOT NULL, source TEXT NOT NULL,
    clientId TEXT NOT NULL, clientSecret TEXT, PRIMARY KEY(issuer, redirectUri, scope)
  );
  CREATE TABLE IF NOT EXISTS tet_integration_signins (
    state TEXT PRIMARY KEY, row TEXT NOT NULL, expiresAt INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS tet_integration_rules (
    integration TEXT NOT NULL, tool TEXT NOT NULL, recipient TEXT NOT NULL, createdAt INTEGER NOT NULL,
    PRIMARY KEY(integration, tool, recipient)
  )`);
  const sql = db.createTagStore();
  const clients = {
    get(issuer, redirectUri, scope) {
      return sql.get`SELECT * FROM tet_integration_clients
        WHERE issuer=${issuer} AND redirectUri=${redirectUri} AND scope=${scope}`;
    },
    put({ issuer, redirectUri, scope, source, clientId, clientSecret }) {
      sql.run`INSERT OR REPLACE INTO tet_integration_clients VALUES
        (${issuer},${redirectUri},${scope},${source},${clientId},${clientSecret ?? null})`;
    },
  };
  const signins = {
    put(row) {
      sql.run`DELETE FROM tet_integration_signins WHERE expiresAt<=${now()}`;
      sql.run`INSERT INTO tet_integration_signins VALUES (${row.state},${JSON.stringify(row)},${row.expiresAt})`;
    },
    take(state) {
      const saved = sql.get`DELETE FROM tet_integration_signins WHERE state=${state} RETURNING row`;
      if (saved) return JSON.parse(saved.row);
    },
  };

  // What the person always allows: one tool of one integration for one recipient. Kept apart from the entries, so a
  // managed integration can have rules, no saved form brings one back and backups carry them.
  const rules = {
    list: id => sql.all`SELECT tool,recipient,createdAt FROM tet_integration_rules WHERE integration=${id} ORDER BY tool,recipient`
      .map(row => ({ ...row, createdAt: new Date(row.createdAt).toISOString() })),
    has: (id, tool, recipient) => !!sql.get`SELECT 1 FROM tet_integration_rules
      WHERE integration=${id} AND tool=${tool} AND recipient=${recipient}`,
    add(id, tool, recipient) {
      sql.run`INSERT OR IGNORE INTO tet_integration_rules VALUES (${id},${tool},${recipient},${now()})`;
    },
    remove: (id, tool, recipient) => sql.run`DELETE FROM tet_integration_rules
      WHERE integration=${id} AND tool=${tool} AND recipient=${addressOf(recipient)}`.changes > 0,
  };

  function write(id, row, { client, keepConnection, expireActions, clearState } = {}) {
    db.exec("SAVEPOINT integration");
    try {
      if (!keepConnection) sql.run`DELETE FROM tet_integration_signins WHERE row->>'integration'=${id}`;
      if (expireActions) {
        sql.run`UPDATE tet_integration_actions SET status='expired', resolvedAt=${now()}
          WHERE integration=${id} AND status='pending'`;
        if (!row) sql.run`DELETE FROM tet_integration_rules WHERE integration=${id}`;
      }
      if (!row || row.entry.disconnected || clearState) {
        sql.run`DELETE FROM tet_integration_state WHERE integration=${"person:" + id}`;
      }
      sql.run`DELETE FROM tet_integration_secrets WHERE integration=${id}`;
      if (client) clients.put(client);
      if (row) {
        sql.run`INSERT OR REPLACE INTO tet_integrations VALUES
          (${id},${JSON.stringify(row.entry)},${Number(row.setup)},${row.generation},${now()})`;
        for (const [field, value] of Object.entries(row.secrets)) {
          sql.run`INSERT INTO tet_integration_secrets VALUES (${id},${field},${value})`;
        }
      } else {
        sql.run`DELETE FROM tet_integrations WHERE id=${id}`;
        sql.run`DELETE FROM tet_integration_clients WHERE scope=${"integration:" + id}`;
      }
      db.exec("RELEASE integration");
    } catch (error) {
      db.exec("ROLLBACK TO integration; RELEASE integration");
      throw error;
    }
  }

  return {
    clients, signins, rules, write,
    expire() {
      const expired = sql.all`SELECT id FROM tet_integrations WHERE setup=1 AND updatedAt<=${now() - 24 * 60 * 60_000}`;
      for (const { id } of expired) write(id);
      return expired.length;
    },
    rows() {
      return sql.all`SELECT * FROM tet_integrations ORDER BY rowid`.map(({ id, entry, setup, generation }) => {
        const secrets = sql.all`SELECT field,value FROM tet_integration_secrets WHERE integration=${id}`;
        let config;
        try { config = JSON.parse(entry); } catch { /* Listed as failed until removed. */ }
        return { id, entry: config ?? {}, setup: !!setup, generation,
          secrets: Object.fromEntries(secrets.map(({ field, value }) => [field, value])) };
      });
    },
    signingIn(state) {
      return sql.get`SELECT row->>'integration' AS integration FROM tet_integration_signins WHERE state=${state}`?.integration;
    },
    saveGrant(id, grant) {
      sql.run`UPDATE tet_integration_secrets SET value=${JSON.stringify(grant)} WHERE integration=${id} AND field='grant'`;
    },
  };
}
