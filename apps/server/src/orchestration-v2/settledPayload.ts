import * as NodeUtil from "node:util";
import * as NodeZlib from "node:zlib";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class TurnItemCodecError extends Schema.TaggedError<TurnItemCodecError>()(
  "TurnItemCodecError",
  { cause: Schema.Defect() },
) {}

const compress = NodeUtil.promisify(NodeZlib.deflateRaw);
const magic = 0x54334401; // T3D, version 1 (raw DEFLATE)
const header = 12;
const maximum = 2 * 1024 * 1024;

// Keep compression off the event loop. Include the SQL summary in the savings test.
export async function encodeSettledPayloadJson(json: string, overhead = 0) {
  const size = Buffer.byteLength(json);
  if (size < 1024 || size > maximum || !json.isWellFormed()) return json;
  const body = await compress(json, { level: 6 });
  if (header + body.length + overhead >= size * 0.85) return json;
  const frame = Buffer.allocUnsafe(header + body.length);
  frame.writeUInt32BE(magic);
  frame.writeUInt32BE(size, 4);
  frame.writeUInt32BE(NodeZlib.crc32(body), 8);
  body.copy(frame, header);
  return frame;
}

export function decodePayloadJson(value: string | Uint8Array): string {
  if (typeof value === "string") return value;
  const frame = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (frame.length <= header || frame.readUInt32BE() !== magic) {
    throw new Error("Unknown turn item payload format");
  }
  const size = frame.readUInt32BE(4);
  const body = frame.subarray(header);
  if (size > maximum || frame.length >= size || NodeZlib.crc32(body) !== frame.readUInt32BE(8)) {
    throw new Error("Invalid turn item payload frame");
  }
  // Node's types omit the result shape for info: true.
  const { buffer, engine } = NodeZlib.inflateRawSync(body, {
    maxOutputLength: size,
    info: true,
  }) as unknown as { buffer: Buffer; engine: NodeZlib.InflateRaw };
  if (engine.bytesWritten !== body.byteLength || buffer.length !== size) {
    throw new Error("Invalid turn item payload length");
  }
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer);
}

export const readPayloadJson = (value: string | Uint8Array) =>
  typeof value === "string"
    ? Effect.succeed(value)
    : Effect.try({
        try: () => decodePayloadJson(value),
        catch: (cause) => new TurnItemCodecError({ cause }),
      });
