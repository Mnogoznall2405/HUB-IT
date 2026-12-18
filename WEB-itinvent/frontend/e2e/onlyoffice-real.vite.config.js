import baseConfig from '../vite.config.js';

// Real-DS acceptance stack: main dev config + an /onlyoffice proxy that
// mirrors what IIS does in production (the SPA loads the DS api.js through
// the app origin). E2E_DS_TARGET overrides the Document Server address, e.g.
// a dead port to exercise the OfficeViewFrame error fallback.
export default (async (env) => {
  const config = await baseConfig(env);
  const dsTarget = process.env.E2E_DS_TARGET || 'http://10.103.0.11:8080';
  return {
    ...config,
    server: {
      ...config.server,
      port: 5174,
      strictPort: true,
      proxy: {
        ...(config.server && config.server.proxy),
        '/onlyoffice': {
          target: dsTarget,
          // Preserve the browser Host like IIS does: the DS builds its
          // cache/socket URLs from the request Host, so emitted URLs stay
          // same-origin with the app (changeOrigin would leak the LAN host).
          changeOrigin: false,
          ws: true,
          // IIS strips the public prefix upstream; the DS serves /web-apps directly.
          rewrite: (path) => path.replace(/^\/onlyoffice/, ''),
        },
        // DS emits document cache URLs at <host>/cache/... — route them too.
        '/cache': {
          target: dsTarget,
          changeOrigin: false,
          ws: true,
        },
        '/10.0.0-': {
          target: dsTarget,
          changeOrigin: false,
          ws: true,
        },
      },
    },
  };
});
