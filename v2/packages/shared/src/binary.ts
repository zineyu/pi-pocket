export const BINARY_FRAME_HEADER_BYTES = 5;
export const BINARY_CHANNEL_MAX = 0xff;
export const CHANNEL_BROWSER_FRAME = 1;
export const BINARY_STREAM_ID_MAX = 0xffffffff;

export interface BinaryFrame {
    readonly channelId: number;
    readonly streamId: number;
    readonly payload: Uint8Array;
}

/** Encode a binary frame: 1-byte channel id, 4-byte big-endian stream id, payload. */
export function encodeBinaryFrame(
    channelId: number,
    streamId: number,
    payload: Uint8Array,
): Uint8Array {
    if (!Number.isInteger(channelId) || channelId < 0 || channelId > BINARY_CHANNEL_MAX) {
        throw new RangeError(`channelId must be an integer from 0 to ${BINARY_CHANNEL_MAX}`);
    }

    if (!Number.isInteger(streamId) || streamId < 0 || streamId > BINARY_STREAM_ID_MAX) {
        throw new RangeError(`streamId must be an integer from 0 to ${BINARY_STREAM_ID_MAX}`);
    }

    const frame = new Uint8Array(BINARY_FRAME_HEADER_BYTES + payload.byteLength);

    frame[0] = channelId;
    new DataView(frame.buffer, frame.byteOffset, frame.byteLength).setUint32(1, streamId, false);
    frame.set(payload, BINARY_FRAME_HEADER_BYTES);

    return frame;
}

export function decodeBinaryFrame(data: Uint8Array): BinaryFrame | null {
    if (data.byteLength < BINARY_FRAME_HEADER_BYTES) {
        return null;
    }

    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);

    return {
        channelId: data[0] ?? 0,
        streamId: view.getUint32(1, false),
        payload: data.subarray(BINARY_FRAME_HEADER_BYTES),
    };
}
