import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { candidates } from "../persistence/Migrations/170_SettledTurnItems.ts";
import { encodeSettledPayloadJson, TurnItemCodecError } from "./settledPayload.ts";

interface CandidateCursor {
  updatedAt: string;
  rowid: number;
}

export const candidatePage = (sql: SqlClient.SqlClient, cutoff: string, cursor?: CandidateCursor) =>
  sql<
    CandidateCursor & { bytes: number }
  >`SELECT updated_at AS updatedAt, rowid, octet_length(payload_json) AS bytes
  FROM orchestration_v2_projection_turn_items
  WHERE ${sql.literal(candidates)} AND updated_at < ${cutoff}
    ${cursor ? sql`AND (updated_at, rowid) > (${cursor.updatedAt}, ${cursor.rowid})` : sql``}
  ORDER BY updated_at, rowid LIMIT 32`;

// Fetch keys first. Keep large outputs on pages of their own, and never hold
// a writer reservation while reading JSON or waiting for the compression pool.
export const compressTurnItems = Effect.fn("ProjectionMaintenance.compressTurnItems")(function* (
  sql: SqlClient.SqlClient,
  now: DateTime.Utc,
  betweenPages: Effect.Effect<void>,
  offline: boolean,
) {
  const cutoff = DateTime.formatIso(DateTime.subtract(now, { hours: 24 }));
  const started = yield* Clock.monotonicTimeNanos;
  let visited = 0;
  let bytes = 0;
  let compressed = 0;
  let cursor: CandidateCursor | undefined;
  while (
    offline ||
    (visited < 16384 &&
      bytes < 96 * 1024 * 1024 &&
      (yield* Clock.monotonicTimeNanos) - started < 120_000_000_000n)
  ) {
    const keys = yield* candidatePage(sql, cutoff, cursor).pipe(NodeSqliteClient.readOnly);
    if (keys.length === 0) break;
    const ids: number[] = [];
    let pageBytes = 0;
    for (const key of keys) {
      if (ids.length && pageBytes + key.bytes > 128 * 1024) break;
      ids.push(key.rowid);
      pageBytes += key.bytes;
      // Advance even if the update misses, but never past the byte-limited batch.
      cursor = key;
    }
    visited += ids.length;
    bytes += pageBytes;

    // SQL still needs the fold, lookup and search fields. Keep attachment
    // scans on the original text and cache the exact json_tree export floor.
    const rows = yield* sql<{
      rowid: number;
      payload_json: string;
      summary: string | null;
      output_bytes: number;
    }>`SELECT rowid, payload_json,
        CASE WHEN json_valid(payload_json) AND NOT (type = 'dynamic_tool' AND (
          payload_json LIKE '%htmlRender%' OR payload_json LIKE '%t3McpApp%'
          OR payload_json LIKE '%preview_recording_stop%'))
        THEN json_object('type',type,'runId',run_id,
          'toolName',json_extract(payload_json,'$.toolName'),
          'requestId',json_extract(payload_json,'$.requestId'),
          'input',CASE WHEN type = 'command_execution' THEN json_extract(payload_json,'$.input') END)
        END AS summary,
        CASE WHEN type IN ('command_execution','dynamic_tool') AND json_valid(payload_json)
          THEN (SELECT COALESCE(SUM(octet_length(leaf.value)),0)
            FROM json_tree(payload_json,'$.output') leaf WHERE leaf.type = 'text')
          ELSE 0 END AS output_bytes
      FROM orchestration_v2_projection_turn_items
      WHERE rowid IN ${sql.in(ids)} AND ${sql.literal(candidates)} AND updated_at < ${cutoff}
    `.pipe(NodeSqliteClient.readOnly);
    if (rows.length) {
      const writes = yield* Effect.forEach(
        rows,
        (row) =>
          Effect.gen(function* () {
            const summary = row.summary;
            const encoded =
              summary === null
                ? row.payload_json
                : yield* Effect.tryPromise({
                    try: () =>
                      encodeSettledPayloadJson(row.payload_json, Buffer.byteLength(summary) + 16),
                    catch: (cause) => new TurnItemCodecError({ cause }),
                  });
            const blob = typeof encoded === "string" ? null : encoded;
            // A foreground upsert may have replaced this row, even at the same timestamp.
            return sql`UPDATE orchestration_v2_projection_turn_items
          SET payload_bytes = octet_length(payload_json), payload_blob = ${blob},
              output_bytes = ${blob === null ? null : row.output_bytes},
              payload_json = ${blob === null ? row.payload_json : row.summary}
          WHERE rowid = ${row.rowid} AND ${sql.literal(candidates)}
            AND updated_at < ${cutoff} AND payload_json = ${row.payload_json}
          RETURNING payload_blob IS NOT NULL AS compressed`;
          }),
        { concurrency: 4 },
      );
      const results = yield* NodeSqliteClient.withAtomicBatches(sql, (batch) => batch(writes));
      for (const result of results) if (result[0]?.compressed === 1) compressed++;
    }
    yield* betweenPages;
  }
  return compressed;
});
