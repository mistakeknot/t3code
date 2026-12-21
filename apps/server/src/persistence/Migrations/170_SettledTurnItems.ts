import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Keep this predicate identical in the maintenance seek. A non-null byte count
// also retires rows that didn't save enough space, until the next upsert.
export const candidates = `payload_bytes IS NULL AND inline_work_output = 0
  AND type IN ('command_execution','dynamic_tool','reasoning','file_change')
  AND status IN ('completed','failed','cancelled','interrupted','rolled_back')
  AND typeof(payload_json) = 'text'
  AND octet_length(payload_json) BETWEEN 1024 AND 2097152`;

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Migrations editing payload_json must decode COALESCE(payload_blob, payload_json)
  // and rebuild the frame and summary, or write full JSON and clear payload_blob,
  // payload_bytes and output_bytes. Otherwise readers may see a stale blob.
  yield* sql`ALTER TABLE orchestration_v2_projection_turn_items ADD COLUMN payload_blob BLOB`;
  yield* sql`ALTER TABLE orchestration_v2_projection_turn_items ADD COLUMN payload_bytes INTEGER`;
  yield* sql`ALTER TABLE orchestration_v2_projection_turn_items ADD COLUMN output_bytes INTEGER`;
  yield* sql`CREATE INDEX orchestration_v2_settled_work_idx
    ON orchestration_v2_projection_turn_items(updated_at)
    WHERE ${sql.literal(candidates)}`;
});
