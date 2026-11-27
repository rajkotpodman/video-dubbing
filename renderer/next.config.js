/** @type {import('next').NextConfig} */
const path = require('path');
const webpack = require('webpack');

module.exports = {
  trailingSlash: true,
  images: {
    unoptimized: true,
  },
  output: 'export',
  distDir: process.env.NODE_ENV === 'production' ? '../app' : '.next',
  webpack: (config, { isServer }) => {
    // Add types directory to webpack resolve paths
    config.resolve.modules.push(path.resolve('./types'));

    // The jassub 2.5.6 release package is missing dist/default.woff2 (upstream packaging bug).
    // This file is only referenced when defaultFont/availableFonts are not provided; we always pass fonts explicitly,
    // so it is dead code—replace with an empty placeholder file so the build passes.
    config.plugins.push(
      new webpack.NormalModuleReplacementPlugin(
        /^\.\/default\.woff2$/,
        path.resolve(__dirname, 'lib/jassub-default-font.woff2'),
      ),
    );

    // jassub's WebGL2 / WebGL1 / 2D renderers hardcode `desynchronized: true` (low-latency canvas) in the Worker,
    // which on Windows gets promoted to an independent DirectComposition overlay, turning the entire video preview pure black.
    // Instead of patching jassub's source code: inject an `import guard` line at the very top of its Worker entry,
    // which at runtime changes "request desynchronized" to "do not request on Windows", keeping upstream behavior on other platforms.
    // See lib/jassub/syncCanvasGuard.ts for root cause, evidence, and trade-offs;
    // lib/__tests__/jassubWorkerGuardWiring.test.ts verifies whether the rule still matches the real jassub Worker entry;
    // if the rule misses, the build will not fail, so CI also runs
    // scripts/check-jassub-worker-guard.mjs after `yarn build` to verify the guard is actually included in the output artifact.
    config.module.rules.push({
      test: /node_modules[\\/]jassub[\\/]dist[\\/]worker[\\/]worker\.js$/,
      enforce: 'pre',
      loader: path.resolve(__dirname, 'lib/jassub-worker-guard-loader.js'),
      options: { guard: path.resolve(__dirname, 'lib/jassub/workerGuard.ts') },
    });

    // Ensure TypeScript files are handled properly
    config.module.rules.push({
      test: /\.tsx?$/,
      use: [
        {
          loader: 'babel-loader',
          options: {
            presets: ['@babel/preset-typescript'],
          },
        },
      ],
    });

    return config;
  },
};
