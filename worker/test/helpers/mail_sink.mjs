import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const SCHEMA = readFileSync(new URL("../../migrations/0042_mail_sink.sql", import.meta.url), "utf8");

export function createMailSink({ migrations = [] } = {}) {
  const sqlite = new DatabaseSync(":memory:");
  for (const migration of migrations) sqlite.exec(readFileSync(migration, "utf8"));
  sqlite.exec(SCHEMA);

  function inbox(to) {
    const messages = sqlite.prepare("SELECT * FROM mail_sink ORDER BY rowid").all().map((row) => ({
      ...row,
      to: JSON.parse(row.to),
      headers: JSON.parse(row.headers),
    }));
    return to == null ? messages : messages.filter((message) => [message.to].flat().includes(to));
  }

  return {
    env: {
      MAIL_TRANSPORT: "sink",
      ANALYTICS_ENVIRONMENT: "development",
      DB: {
        prepare(sql) {
          const stmt = sqlite.prepare(sql);
          function bound(values) {
            return {
              bind: (...args) => bound(args),
              async first() { return stmt.get(...values) ?? null; },
              async all() { return { results: stmt.all(...values) }; },
              async run() { return { success: true, meta: { changes: Number(stmt.run(...values).changes) } }; },
            };
          }
          return bound([]);
        },
      },
    },
    inbox,
    last: (to) => inbox(to).at(-1),
    close: () => sqlite.close(),
  };
}

export function linksIn(message) {
  return [...(message.html || "").matchAll(/\bhref="([^"]+)"/g)]
    .map(([, href]) => new URL(href.replaceAll("&amp;", "&").replaceAll("&#39;", "'").replaceAll("&quot;", '"')));
}
