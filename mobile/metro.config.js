// Monorepo Metro config: lets the Expo app import shared domain types/logic
// straight from ../shared/src (see docs/Mobile_Client_Plan.md, Phase 0), and the
// server's sync engine straight from ../src (as `@qtask/server/...`), with Node
// built-ins replaced by the Hermes shims in src/shims.
const { getDefaultConfig } = require('expo/metro-config');
const fs = require('fs');
const path = require('path');

const projectRoot = __dirname;
const workspaceRoot = path.resolve(projectRoot, '..');
const serverRoot = path.resolve(workspaceRoot, 'src');
const shimDir = path.resolve(projectRoot, 'src/shims');

const config = getDefaultConfig(projectRoot);

config.watchFolders = [workspaceRoot];
config.resolver.nodeModulesPaths = [
  path.resolve(projectRoot, 'node_modules'),
  path.resolve(workspaceRoot, 'node_modules'),
];
config.resolver.extraNodeModules = {
  '@qtask/shared': path.resolve(workspaceRoot, 'shared/src'),
  '@qtask/server': serverRoot,
};

// Node built-ins used by ../src/sync, ../src/data/memory and ../src/data/query.
const shim = (f) => path.join(shimDir, f);
const NODE_SHIMS = {
  // Only its ObjectId, for the server's material/staple helpers.
  mongoose: shim('mongoose.ts'),
  'node:crypto': shim('crypto.ts'),
  crypto: shim('crypto.ts'),
  'node:zlib': shim('zlib.ts'),
  zlib: shim('zlib.ts'),
  'node:util': shim('util.ts'),
  util: shim('util.ts'),
  'node:events': shim('events.ts'),
  events: shim('events.ts'),
  'node:fs': shim('fs.ts'),
  'node:fs/promises': shim('fs.ts'),
  fs: shim('fs.ts'),
  'fs/promises': shim('fs.ts'),
  'node:path': shim('path.ts'),
  path: shim('path.ts'),
  'node:os': shim('os.ts'),
  os: shim('os.ts'),
  'node:net': shim('net.ts'),
  net: shim('net.ts'),
  // Only src/sync/ble/sim.ts (the simulated radio) needs it.
  'node:async_hooks': shim('async_hooks.ts'),
  async_hooks: shim('async_hooks.ts'),
};

const isInside = (file, dir) => {
  const rel = path.relative(dir, file);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};

const upstreamResolve = config.resolver.resolveRequest;

config.resolver.resolveRequest = (context, moduleName, platform) => {
  const shimPath = NODE_SHIMS[moduleName];
  if (shimPath) return { type: 'sourceFile', filePath: shimPath };

  // The server code is ESM TypeScript that imports its siblings as './x.js' (NodeNext
  // style). In the workspace (not node_modules), when the .js file does not exist, use the
  // .ts/.tsx source next to it.
  const origin = context.originModulePath;
  if (
    moduleName.startsWith('.') &&
    /\.[cm]?js$/.test(moduleName) &&
    isInside(origin, workspaceRoot) &&
    !origin.split(path.sep).includes('node_modules')
  ) {
    const target = path.resolve(path.dirname(origin), moduleName);
    if (!fs.existsSync(target)) {
      const base = target.replace(/\.[cm]?js$/, '');
      for (const ext of ['.ts', '.tsx', '.mts', '.cts']) {
        if (fs.existsSync(base + ext)) return { type: 'sourceFile', filePath: base + ext };
      }
    }
  }

  return (upstreamResolve ?? context.resolveRequest)(context, moduleName, platform);
};

module.exports = config;
