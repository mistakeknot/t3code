import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Per-thread replay, snapshots and purge constrain all three keys before the
  // sequence range. Putting sequence first would walk legacy rows even for an
  // empty V2 range. Mixed-version heads use the unique stream_version index.
  yield* sql`DROP INDEX IF EXISTS idx_orch_events_stream_sequence`;
  yield* sql`DROP INDEX IF EXISTS idx_orchestration_events_agent_stream_sequence`;
  yield* sql`
    CREATE INDEX idx_orchestration_events_agent_stream_sequence
    ON orchestration_events(aggregate_kind, stream_id, application_event_version, sequence)
  `;

  // Provider progress usually has no command. Command replay always uses equality.
  yield* sql`DROP INDEX IF EXISTS idx_orch_events_command_id`;
  yield* sql`
    CREATE INDEX idx_orch_events_command_id ON orchestration_events(command_id)
    WHERE command_id IS NOT NULL
  `;
});
