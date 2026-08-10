# Custom Raster Transport

Status: detailed design approved for implementation.

The custom raster transport is an experimental visual envelope around the
existing `packFrame()` bytes. It does not change the file container, fountain
code, or the 20-byte transfer frame header. QR-M3 remains the compatibility and
fallback transport.

## Logical geometry

The rendered square is 304 by 304 logical modules:

- 4-module quiet border on every side;
- four 144 by 144 lanes in a 2 by 2 arrangement;
- 8-module horizontal and vertical center gutters;
- one 12 by 12 locator in each outer corner;
- reference cells for black, white, exposure, and frame phase;
- integer-pixel display scaling with image smoothing disabled.

The receiver derives a projective transform from the four locators and samples
known module centers. A top and bottom phase strip repeats the low eight bits of
the display tick. A mismatch marks a refresh-transition capture and rejects the
whole camera frame before error correction.

## Lane capacity

Each lane carries nine shortened application blocks encoded as RS(255,223) over
GF(256):

| Quantity | Bytes |
| --- | ---: |
| Reed-Solomon input | 9 x 223 = 2007 |
| Raster envelope header | 8 |
| Existing packed transfer frame | up to 1995 |
| Raster CRC32 | 4 |
| Reed-Solomon output | 9 x 255 = 2295 |

The existing packed frame contains its 20-byte header, leaving a maximum
fountain block length of 1975 bytes.

## Raster envelope

All integers are little-endian.

| Offset | Type | Meaning |
| ---: | --- | --- |
| 0 | u8 | magic `0x44` (`D`) |
| 1 | u8 | magic `0x4f` (`O`) |
| 2 | u8 | raster protocol version, initially 1 |
| 3 | u8 | raster profile identifier |
| 4 | u16 | packed transfer frame length |
| 6 | u8 | flags, initially 0 |
| 7 | u8 | reserved, must be 0 |
| 8 | bytes | packed transfer frame |
| 2003 | u32 | CRC32 of bytes 0 through 2002 |

The decoder validates magic, version, profile, flags, reserved fields, length,
Reed-Solomon result, and CRC before exposing packed transfer bytes. Invalid
lanes are erasures and must never reach `parseFrame()` or `LTDecoder`.

Before module mapping, the fixed-size envelope is whitened with a deterministic
profile/lane mask. The nine encoded codewords are interleaved column-major so a
localized blur is spread across codewords. Both transforms are public,
deterministic, and covered by golden vectors; they are not encryption.

## Profiles

| Profile | Fountain block | Display rate | Lanes | Nominal effective rate* |
| --- | ---: | ---: | ---: | ---: |
| H1 | 1975 bytes | 24 Hz | 4 | about 161 KiB/s |
| H2 | 1975 bytes | 30 Hz | 4 | about 201 KiB/s |

\* After the current approximately 15 percent fountain overhead, before camera
losses and periodic bootstrap frames.

### Sender integration

The sender keeps compatibility QR as the default transport and restores the
existing S2/M3 profile choice exactly as before. H1 and H2 are separate manual
experimental choices and are not part of the QR calibration cycle.

For a raster stream, `RasterProfile.fountainBlockBytes` is passed directly to
`LTEncoder` and `packFrame()`. Every data display tick claims four continuous
uint32 fountain sequence numbers, one for each lane. The phase tag carries only
the low eight bits of the independent display tick, so its wrap never resets or
repeats fountain sequence numbers.

## Bootstrap and recovery

A full-screen QR bootstrap replaces one raster tick every 60 display ticks. Its
binary payload carries bootstrap magic, protocol version, profile, logical grid
size, session identifier, epoch, and CRC32. The QR occupies the same display
square as the raster so its detected quadrilateral initializes raster geometry.

The receiver state machine is:

```text
QR_ACQUIRE -> RASTER_LOCKED -> RASTER_RECOVERING -> QR_ACQUIRE
```

`QR_ACQUIRE` runs the existing ZXing path. `RASTER_LOCKED` samples raster
frames. Locator or phase failures enter `RASTER_RECOVERING`; the next valid
bootstrap refreshes geometry and returns to `RASTER_LOCKED`. Existing QR data
frames remain valid in every state.

## Decode pipeline

```text
camera RGBA -> locator tracking -> homography -> module confidence
-> phase validation -> mask removal -> deinterleave -> RS decode
-> envelope validation -> CRC32 -> parseFrame -> LTDecoder -> SHA-256
```

A dedicated raster worker processes all four lanes from one transferred camera
frame. If it is busy, the capture is dropped. This preserves the current
bounded-memory behavior and lets the fountain code absorb backpressure.

## Implementation boundaries

Shared core owns profiles, bootstrap and envelope formats, CRC, Reed-Solomon,
interleaving, module layout, and synthetic fixtures. Sender code owns bootstrap
scheduling, raster rendering, profile UI, and lookahead. Receiver code owns
capture dispatch, geometry tracking, sampling, worker lifecycle, recovery, and
diagnostics.

The Reed-Solomon implementation must come from a maintained, permissively
licensed library. The selected dependency and its tree-shaken production size
must be measured before sender and receiver integration.

## Acceptance gates

- Golden byte vectors for bootstrap and envelope formats.
- RS recovery with at most 16 erroneous bytes per codeword.
- Corruption beyond correction is rejected by RS or CRC.
- Synthetic four-lane round trips under perspective, brightness, and localized
  noise.
- Three successful transfers of an incompressible file of at least 20 MB.
- Median effective rate at least 170 KiB/s on the device that reaches about
  100 KiB/s with M3.
- File SHA-256 passes on every accepted transfer.
- Raster relock within three seconds.
- No M3 throughput or correctness regression.
- `npm test` and `npm run build:all` pass.
