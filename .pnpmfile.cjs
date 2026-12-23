// TypeScript 7 (the native compiler) has no classic JS API. Tools that still need that API get
// TypeScript 6's API from the official compat package @typescript/typescript6, instead of
// resolving their `typescript` peer to TypeScript 7 at the root. Everything else (tsc,
// Next.js in CLI mode) uses TypeScript 7.
const NEEDS_TS_API = /^(typescript-eslint|@typescript-eslint\/.+|ts-api-utils)$/;
const TS6_API = 'npm:@typescript/typescript6@6.0.2';

module.exports = {
  hooks: {
    readPackage(pkg) {
      if (NEEDS_TS_API.test(pkg.name) && pkg.peerDependencies?.typescript) {
        delete pkg.peerDependencies.typescript;
        if (pkg.peerDependenciesMeta) delete pkg.peerDependenciesMeta.typescript;
        pkg.dependencies = { ...pkg.dependencies, typescript: TS6_API };
      }
      return pkg;
    },
  },
};
