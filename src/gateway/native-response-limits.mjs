// Whole-text snapshots repeat prior output. Bound transient buffering separately
// from lifetime traffic; never retain the complete wire history in memory.
export const NATIVE_RESPONSE_LIMITS = Object.freeze({
  frames: 4096,
  frameBytes: 1024 * 1024,
  queuedBytes: 8 * 1024 * 1024,
  wireBytes: 256 * 1024 * 1024,
});
export const MAX_CONTINUATION_BYTES = 4096;
export const MAX_CONVERSATION_ID_LENGTH = 256;

// The Pi client can receive large snapshots. Keep the normal gateway limit
// and all cumulative limits intact. Both decoding layers use the same cap.
export const PI_FRAME_BYTES = 4 * 1024 * 1024;
export function frameByteLimit(policy) {
  const limit = policy?.maxBytes ?? NATIVE_RESPONSE_LIMITS.frameBytes;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > PI_FRAME_BYTES) {
    throw new RangeError('Invalid response frame limit');
  }
  return limit;
}
