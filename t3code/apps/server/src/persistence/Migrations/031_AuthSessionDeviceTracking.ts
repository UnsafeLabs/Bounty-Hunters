import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const sessionColumns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(auth_sessions)
  `;

  if (!sessionColumns.some((column) => column.name === "client_device_name")) {
    yield* sql`
      ALTER TABLE auth_sessions
      ADD COLUMN client_device_name TEXT
    `;
  }

  if (!sessionColumns.some((column) => column.name === "last_active_at")) {
    yield* sql`
      ALTER TABLE auth_sessions
      ADD COLUMN last_active_at TEXT
    `;
  }

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_auth_sessions_last_active_at
    ON auth_sessions(last_active_at)
  `;
});
