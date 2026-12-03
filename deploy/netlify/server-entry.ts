/**
 * Netlify Server entry point for the UFA gateway.
 *
 * `dist/index.js` is the production entry the Docker image also runs: it loads
 * config from the environment, builds the Fastify server and listens on
 * `process.env.PORT`, which Netlify sets. Netlify waits up to 10s for it to
 * start listening, so there is nothing else to do here.
 *
 * Settings live in `[server]` in the root `netlify.toml`.
 */
import '../../dist/index.js';
