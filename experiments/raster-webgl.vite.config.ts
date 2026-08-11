import { defineConfig } from "vite";

/** Localhost is a trustworthy origin, so this fixture can exercise WebGL2
 * without inheriting the app's self-signed getUserMedia development TLS. */
export default defineConfig({
  server: {
    host: "127.0.0.1",
    https: false,
    port: 4176,
    strictPort: true,
  },
});
