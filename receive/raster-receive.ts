import { parseFrame } from "../shared/protocol";

export type ParsedRasterPacket = NonNullable<ReturnType<typeof parseFrame>>;

/** The only bridge from raster envelopes into the fountain decoder. Packets
 * that do not pass the existing formal-frame parser remain erasures. */
export function parseRasterPackets(
  packets: readonly Uint8Array[],
  expectedBlockLen?: number,
): ParsedRasterPacket[] {
  const parsed: ParsedRasterPacket[] = [];
  for (const packet of packets) {
    const frame = parseFrame(packet);
    if (frame && (expectedBlockLen === undefined || frame.header.blockLen === expectedBlockLen)) {
      parsed.push(frame);
    }
  }
  return parsed;
}
