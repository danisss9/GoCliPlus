const esbuild = require('esbuild');
const path = require('path');
const fs = require('fs');

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

/**
 * @type {import('esbuild').Plugin}
 */
const esbuildProblemMatcherPlugin = {
  name: 'esbuild-problem-matcher',
  setup(build) {
    build.onStart(() => {
      console.log('[watch] build started');
    });
    build.onEnd((result) => {
      result.errors.forEach(({ text, location }) => {
        console.error(`✘ [ERROR] ${text}`);
        if (location) {
          console.error(`    ${location.file}:${location.line}:${location.column}:`);
        }
      });
      console.log('[watch] build finished');
    });
  },
};

async function main() {
  // Webview assets (browser platform)
  const webviewCtx = await esbuild.context({
    entryPoints: ['src/go-graph-webview.ts', 'src/go-graph-webview.css'],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
    minify: production,
    sourcemap: !production,
    outdir: 'dist',
    plugins: [
      {
        name: 'copy-cytoscape-license',
        setup(build) {
          build.onEnd(() => {
            fs.mkdirSync(path.join(__dirname, 'dist'), { recursive: true });
            try {
              fs.copyFileSync(
                path.join(__dirname, 'node_modules', 'cytoscape', 'LICENSE'),
                path.join(__dirname, 'dist', 'cytoscape-LICENSE.txt'),
              );
            } catch {
              // License file may not exist
            }
          });
        },
      },
    ],
  });

  // Extension host (node platform)
  const ctx = await esbuild.context({
    entryPoints: ['src/extension.ts'],
    bundle: true,
    format: 'cjs',
    minify: production,
    sourcemap: !production,
    sourcesContent: false,
    platform: 'node',
    outfile: 'dist/extension.js',
    external: ['vscode'],
    alias: {
      'jsonc-parser': path.join(__dirname, 'node_modules', 'jsonc-parser', 'lib', 'esm', 'main.js'),
    },
    logLevel: 'silent',
    plugins: [esbuildProblemMatcherPlugin],
  });

  if (watch) {
    await webviewCtx.watch();
    await ctx.watch();
  } else {
    await webviewCtx.rebuild();
    await webviewCtx.dispose();
    await ctx.rebuild();
    await ctx.dispose();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
