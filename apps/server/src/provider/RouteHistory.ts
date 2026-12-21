import { NonNegativeInt, RouteLab } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import type { QuotaBridge, Snapshot } from "./QuotaSnapshotAssembler.ts";

const entry = Schema.optionalKey(
  Schema.Struct({
    generation: NonNegativeInt,
    observedAt: NonNegativeInt,
    prior_hard_floor: Schema.Boolean,
    five_supported: Schema.Boolean,
  }),
);
const serialized = Schema.fromJsonString(
  Schema.Struct({ openai: entry, anthropic: entry, google: entry }),
);
const decode = Schema.decodeUnknownEffect(serialized);
const encode = Schema.encodeEffect(serialized);
const unavailable = () => "provider_unavailable" as const;

// The host provisions one private directory and authoritative bootstrap file per environment.
// After a crash, stop all writers and reconcile prior.json with authoritative generations
// and floor history. Only then discard writing/next, remove the empty writing directory
// and restart. Never promote a partial file or infer exclusive access from lock age.
export const quotaBridge = Effect.fn("RouteHistory.quotaBridge")(function* (
  directory: string,
  read: Effect.Effect<Omit<Snapshot, "prior">, "provider_unavailable">,
) {
  const fs = yield* FileSystem.FileSystem;
  const file = directory + "/prior.json";
  const lock = directory + "/writing";
  const history = Effect.gen(function* () {
    const dir = yield* fs.lstat(directory);
    const stat = yield* fs.lstat(file);
    if (
      !directory.startsWith("/") ||
      dir.type !== "Directory" ||
      (dir.mode & 0o777) !== 0o700 ||
      stat.type !== "File" ||
      (stat.mode & 0o777) !== 0o600 ||
      Number(stat.size) > 4096
    )
      return yield* Effect.fail(unavailable());
    return yield* fs
      .readFileString(file)
      .pipe(Effect.flatMap((text) => decode(text, { onExcessProperty: "error" })));
  }).pipe(Effect.mapError(unavailable));
  return {
    collect: Effect.gen(function* () {
      const prior = yield* history;
      return { ...(yield* read), prior };
    }),
    compareAndSwap: (expected, updates) =>
      Effect.acquireUseRelease(
        fs.makeDirectory(lock, { mode: 0o700 }),
        () =>
          Effect.gen(function* () {
            const current = yield* history;
            for (const lab of RouteLab.literals) {
              if (current[lab]?.generation !== expected[lab]?.generation) return false;
              const update = updates[lab];
              if (
                update &&
                (!current[lab] ||
                  update.generation !== current[lab].generation + 1 ||
                  update.observedAt < current[lab].observedAt)
              )
                return false;
            }
            const temp = lock + "/next";
            const encoded = yield* encode({ ...current, ...updates });
            yield* fs.writeFileString(temp, encoded, {
              flag: "wx",
              mode: 0o600,
            });
            yield* fs.rename(temp, file);
            return true;
          }),
        () => fs.remove(lock, { recursive: true }).pipe(Effect.ignore),
      ).pipe(Effect.mapError(unavailable)),
  } satisfies QuotaBridge;
});
