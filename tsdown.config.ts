/**
 * Standalone build for the ui-cw-terminal plugin (external bundle living
 * outside the dsh monorepo). Mirrors the ui-cw-fileexplorer setup:
 *
 * - node half: src/index.ts → lib/index.js (esm, externalizes peer deps);
 * - browser half: src/client/index.ts → lib/client.js (cjs closure factory
 *   handed to window.__ModuleLoader__.load, externals resolved through the
 *   loader module table);
 * - CSS Modules: `x.module.css` compiles through lightningcss into a hashed
 *   class map and injects a plugin-owned style tag;
 * - plain CSS (xterm.css): minified and injected verbatim — its class names
 *   are internal to xterm and must NOT be hashed.
 */
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, resolve as resolvePath } from 'node:path'
import { transform } from 'lightningcss'
import type { UserConfig } from 'tsdown'

// Resolves bare CSS imports (e.g. '@xterm/xterm/css/xterm.css') to their
// physical file through normal node resolution from this config's location.
const require = createRequire(import.meta.url)

/**
 * Shell-seeded module-table entries a browser bundle must never inline
 * (packages/client/web/src/platform.ts: PLATFORM_MODULES +
 * PRELOADED_CLIENT_EXTERNALS).
 */
const BASELINE_EXTERNALS = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-runtime/client',
] as const

const ID = '@dsh-plugins/ui-cw-terminal'

/** Virtual-id wrapper keeping module CSS away from tsdown's own css pipeline. */
const CSS_VIRTUAL_PREFIX = '\0dsh-css:'
const RAW_CSS_VIRTUAL_PREFIX = '\0dsh-css-raw:'
const CSS_VIRTUAL_SUFFIX = '.mjs'

/** Emit one plugin-owned style injector plus the CSS Modules class map. */
function styleInjectionModule(
  id: string,
  fileId: string,
  css: string,
  classMap?: Readonly<Record<string, string>>,
): string {
  const source = [
    `const css = ${JSON.stringify(css)};`,
    `const tagId = ${JSON.stringify(`${id}/${basename(fileId)}`)};`,
    'if (typeof document !== \'undefined\' && document.querySelector(\'style[data-plugin-css=\' + JSON.stringify(tagId) + \']\') === null) {',
    '  const tag = document.createElement(\'style\');',
    `  tag.dataset.plugin = ${JSON.stringify(id)};`,
    '  tag.dataset.pluginCss = tagId;',
    '  tag.textContent = css;',
    '  document.head.appendChild(tag);',
    '}',
  ]
  source.push(classMap === undefined ? 'export {};' : `export default ${JSON.stringify(classMap)};`)
  return source.join('\n')
}

/** CSS handling: hashed class map for .module.css, verbatim inject for plain .css. */
function cssPlugin(id: string) {
  return {
    name: 'dsh-css-inline',
    resolveId(source: string, importer: string | undefined) {
      if (!source.endsWith('.css')) return null
      const abs = source.startsWith('.')
        ? resolvePath(dirname(importer ?? ''), source)
        : require.resolve(source)
      const prefix = source.endsWith('.module.css') ? CSS_VIRTUAL_PREFIX : RAW_CSS_VIRTUAL_PREFIX
      return prefix + abs + CSS_VIRTUAL_SUFFIX
    },
    async load(this: { addWatchFile(file: string): void }, virtualId: string) {
      const isModule = virtualId.startsWith(CSS_VIRTUAL_PREFIX)
      const isRaw = virtualId.startsWith(RAW_CSS_VIRTUAL_PREFIX)
      if (!isModule && !isRaw) return null
      const prefix = isModule ? CSS_VIRTUAL_PREFIX : RAW_CSS_VIRTUAL_PREFIX
      const fileId = virtualId.slice(prefix.length, -CSS_VIRTUAL_SUFFIX.length)
      this.addWatchFile(fileId)
      const source = await readFile(fileId)
      const { code, exports: cssExports } = transform({
        filename: fileId,
        code: source,
        // Content hash, NOT the path hash (see ui-cw-fileexplorer notes).
        ...(isModule ? { cssModules: { pattern: '[content-hash]_[local]' } } : {}),
        minify: true,
      })
      const classMap: Record<string, string> = {}
      if (isModule) {
        for (const [local, exp] of Object.entries(cssExports ?? {})) classMap[local] = exp.name
      }
      return styleInjectionModule(id, fileId, code.toString(), isModule ? classMap : undefined)
    },
  }
}

const nodeConfig: UserConfig = {
  name: ID,
  entry: ['src/index.ts'],
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  dts: false,
  clean: false,
  deps: {
    neverBundle: (specifier: string) => specifier === '@deepseek-ai/cordis',
    alwaysBundle: (specifier: string) => specifier !== '@deepseek-ai/cordis',
  },
}

const clientConfig: UserConfig = {
  name: `${ID}/client`,
  entry: { client: 'src/client/index.ts' },
  outDir: 'lib',
  format: 'cjs',
  platform: 'browser',
  target: 'es2024',
  dts: false,
  clean: false,
  sourcemap: true,
  deps: {
    neverBundle: (specifier: string) => (BASELINE_EXTERNALS as readonly string[]).includes(specifier),
    alwaysBundle: (specifier: string) => !(BASELINE_EXTERNALS as readonly string[]).includes(specifier),
  },
  define: {
    'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV ?? 'production'),
    'import.meta.env.MODE': JSON.stringify(process.env.NODE_ENV ?? 'production'),
    'import.meta.env': JSON.stringify({ MODE: process.env.NODE_ENV ?? 'production' }),
  },
  plugins: [cssPlugin(ID)],
  outputOptions: {
    entryFileNames: 'client.js',
    banner: `window.__ModuleLoader__.load({ id: ${JSON.stringify(ID)}, factory: (require) => {`,
    footer: 'return module.exports; } });',
    intro: 'var module = { exports: {} }; var exports = module.exports;',
  },
}

export default [nodeConfig, clientConfig]
