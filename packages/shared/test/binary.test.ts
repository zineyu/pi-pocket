import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { BINARY_FRAME_HEADER_BYTES, decodeBinaryFrame, encodeBinaryFrame } from "../src/index.ts";

describe("binary frame codec", () => {
    test("round-trips channel id, stream id, and payload", () => {
        const payload = new Uint8Array([0, 1, 2, 254, 255]);
        const encoded = encodeBinaryFrame(7, 0x01020304, payload);

        assert.equal(encoded.byteLength, BINARY_FRAME_HEADER_BYTES + payload.byteLength);

        const decoded = decodeBinaryFrame(encoded);

        assert.ok(decoded);
        assert.equal(decoded.channelId, 7);
        assert.equal(decoded.streamId, 0x01020304);
        assert.deepEqual([...decoded.payload], [...payload]);
    });

    test("rejects out-of-range fields and short frames", () => {
        assert.throws(() => encodeBinaryFrame(256, 1, new Uint8Array()), RangeError);
        assert.throws(() => encodeBinaryFrame(-1, 1, new Uint8Array()), RangeError);
        assert.throws(() => encodeBinaryFrame(0, 0x1_0000_0000, new Uint8Array()), RangeError);
        assert.equal(decodeBinaryFrame(new Uint8Array([1, 2, 3, 4])), null);
    });
});
