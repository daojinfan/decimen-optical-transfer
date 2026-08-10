# Four-QR synthetic feasibility check

Run `npm run experiment:four-qr` to generate four valid Decimen frames for each
candidate profile, compose them as a 2x2 image with independent four-module
quiet zones, and ask the project's installed `zxing-wasm` reader for four QR
symbols in one call.

The script uses perfect front-facing RGBA images at four pixels per module. It
is a repeatable check of multi-symbol support and the grid raster, not evidence
for camera performance. It does not model focus, perspective, glare, display
refresh transitions, sensor exposure, or mobile CPU limits. Real-device tests
must establish sustained decode rate and effective throughput.
