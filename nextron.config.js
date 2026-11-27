const webpack = require('webpack');

module.exports = {
  // For Webpack customization see the nextron docs; DEV_SIMULATE_* must be read at runtime, do not inject with EnvironmentPlugin
  //
  // https-proxy-agent / http-proxy-agent are pure ESM since v6+, while the main process output background.js
  // is CommonJS (loaded by Electron via require). By default, nextron marks all dependencies in package.json
  // as externals (required at runtime), which triggers ERR_REQUIRE_ESM.
  // Remove these two ESM packages from externals here so webpack bundles them (their transitive dependencies
  // agent-base / proxy-agent-negotiate are not in dependencies, so they are bundled by default).
  webpack: (config) => {
    const BUNDLE_IN = new Set(['https-proxy-agent', 'http-proxy-agent']);
    if (Array.isArray(config.externals)) {
      config.externals = config.externals.filter(
        (ext) => !(typeof ext === 'string' && BUNDLE_IN.has(ext)),
      );
    }
    // proxy-agent-negotiate only runs `await import('kerberos')` for Kerberos/Negotiate proxy auth
    // (which we never enable); kerberos is an optional native module. Ignore it to eliminate noisy bundle warnings.
    config.plugins = config.plugins || [];
    config.plugins.push(
      new webpack.IgnorePlugin({ resourceRegExp: /^kerberos$/ }),
    );
    return config;
  },
};
