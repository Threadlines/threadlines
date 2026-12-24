import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

/** The last `maxBytes` of a body, holding little more than that in memory at any time. */
export const collectTail = <E>(stream: Stream.Stream<Uint8Array, E>, maxBytes: number) =>
  stream.pipe(
    Stream.runFold(
      () => ({ chunks: [] as Uint8Array[], bytes: 0, dropped: false }),
      (state, chunk) => {
        state.chunks.push(chunk);
        state.bytes += chunk.byteLength;
        while (state.bytes > maxBytes) {
          const first = state.chunks[0]!;
          const excess = state.bytes - maxBytes;
          if (first.byteLength <= excess) state.chunks.shift();
          else state.chunks[0] = first.subarray(excess);
          state.bytes -= Math.min(first.byteLength, excess);
          state.dropped = true;
        }
        return state;
      },
    ),
    Effect.map(({ chunks, dropped }) => ({
      text: Buffer.concat(chunks).toString("utf8"),
      dropped,
    })),
  );
