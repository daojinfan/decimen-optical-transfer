# Custom Raster Transport

Status: codec/transport configuration v2.

The custom raster transport wraps existing `packFrame()` bytes. It does not
change the file protocol, fountain code, or the 20-byte transfer frame header.
QR-M3 remains the compatibility and fallback transport.

## Geometry and shared references

The logical raster is fixed at 304 by 304 modules: a 4-module quiet border,
four 144 by 144 lanes, and 8-module center gutters. Each lane has a 12 by 12
outer-corner locator. The center gutters are owned by the shared grid format:

- the top and bottom vertical gutter tags encode the low eight display-tick
  bits as Gray code, complement each row, and repeat both rows;
- the horizontal gutter contains fixed 8 by 8 black, white, and checker cells.

The decoder rejects invalid references or disagreeing phase tags before lane
error correction. These cells do not consume lane capacity.

## Codec format

V2 uses fixed codec format id 1. Geometry, whitening, interleaving, and
RS(255,223) are properties of this format, not of the selected frame rate.
Whitening is derived from the format id and lane number, so equal byte
positions in different lanes do not share the same mask. V1 profile ids 1 and
2 remain only for legacy bootstrap parsing and legacy mask decoding.

The selected fountain block length determines the exact packed-frame length
and number of RS codewords:

| Fountain block | Packed frame | Envelope + CRC | RS groups | Encoded bytes |
| ---: | ---: | ---: | ---: | ---: |
| 500 | 520 | 532 | 3 | 765 |
| 1000 | 1020 | 1032 | 5 | 1275 |
| 1465 | 1485 | 1497 | 7 | 1785 |
| 1975 | 1995 | 2007 | 9 | 2295 |

Only the selected encoded bytes are mapped and decoded. Remaining data
modules use a deterministic lane-derived filler. Codewords are interleaved
column-major before module mapping. Whitening and interleaving are reversible,
deterministic transforms, not encryption.

## Raster envelope

All integers are little-endian. V2 envelopes have this layout:

| Offset | Type | Meaning |
| ---: | --- | --- |
| 0 | u8 | magic `0x44` (`D`) |
| 1 | u8 | magic `0x4f` (`O`) |
| 2 | u8 | version 2 |
| 3 | u8 | fixed format id 1 |
| 4 | u16 | exact packed-frame length |
| 6 | u8 | flags, must be 0 |
| 7 | u8 | reserved, must be 0 |
| 8 | bytes | packed transfer frame |
| variable | u32 | CRC32 over header and packet |

The decoder validates magic, version, format, flags, reserved byte, exact
configured packet length, padding, RS result, and CRC before returning packet
bytes. V1 envelopes retain their original byte-3 profile id and fixed nine
codewords unchanged.

## Transport settings

Frame rate and fountain block length are freely composable:

- frame rate: 10, 15, 20, 24, 30, or 60 FPS;
- fountain block length per lane: 500, 1000, 1465, or 1975 bytes;
- lanes: 4.

This yields 24 transport configurations. `getRasterTransportConfig(fps,
blockLen)` returns the canonical configuration. `rasterCodecFor(config)`
returns exact data, encoded, packet, and RS group sizes. H1/H2 must not be used
to represent new streams.

## Bootstrap and scheduling

Bootstrap is a fixed QR Version 1-L payload using mask 4 and quiet zone 4. V2
keeps the payload at 16 bytes:

| Offset | Type | Meaning |
| ---: | --- | --- |
| 0 | u16 | bootstrap magic |
| 2 | u8 | version 2 |
| 3 | u8 | actual FPS |
| 4 | u16 | fountain block length |
| 6 | u16 | session id |
| 8 | u32 | epoch |
| 12 | u32 | CRC32 of bytes 0 through 11 |

The parser also accepts v1 bootstrap profile 1 as 24 FPS / 1975 bytes and
profile 2 as 30 FPS / 1975 bytes.

A stream starts with a bootstrap burst lasting at least 500 ms. At each
five-second boundary it emits a burst lasting at least 200 ms. Durations round
up to whole display ticks; the exact integer plan is returned by
`rasterTickPlan(fps)`. Bootstrap ticks never allocate fountain sequence
numbers, so data ticks always consume four continuous sequence numbers.

The steady-state theoretical effective rate is:

```text
fps * 4 * blockLen * (dataTicks / cycleTicks) / 1.15
```

`rasterTransportMetrics(config)` computes this from the same integer tick plan
used by `RasterSchedule(config)`.

The sender samples `requestAnimationFrame` timestamps to estimate the physical
refresh period. When the refresh rate is an integer multiple of the requested
rate, each raster is held for that exact number of effective refreshes (2 at
30 FPS, 3 at 20 FPS, and 4 at 15 FPS on a 60 Hz display). Fractional or
non-standard refresh ratios use an absolute-time fallback that retains phase
instead of accumulating callback jitter. A missed rAF callback counts as the
number of physical refreshes covered by its timestamp gap.

Raster rendering remains three frames ahead, but the speculative queue does
not own the transport clock. `displayTick` and fountain sequence state commit
only after the prepared image has been drawn to the canvas. An empty queue or
a missed callback therefore delays the next logical frame without skipping
sequence numbers or bootstrap ticks.

## API migration

New sender/receiver integrations should:

1. resolve settings with `getRasterTransportConfig()`;
2. advertise them with `packRasterBootstrap(config, sessionId, epoch)`;
3. construct `CommittedRasterSchedule(config)` for a lookahead sender, or
   `RasterSchedule(config)` when ticks are generated only at submission time;
4. use the same config with envelope, ECC, and grid encode/decode functions.

Existing no-argument `RasterSchedule`, `RASTER_PROFILES.H1/H2`, and v1 parse
paths are compatibility surfaces for the already integrated v1 sender and
receiver. They do not define v2 settings.

## Decode pipeline

```text
camera RGBA -> locator tracking -> homography -> module confidence
-> phase/reference validation -> mask removal -> deinterleave -> RS decode
-> envelope validation -> CRC32 -> parseFrame -> LTDecoder -> SHA-256
```
