/**
 * pnpm 11.7.0 isolates package trees in v11/links. Two dependencies of
 * dsh 0.4.0-rc.1 rely on hoisting. Only retry those missing imports from
 * their owning packages, preserving the Host's own modules and conditions.
 */
import { readFileSync, realpathSync } from 'node:fs'
import { createRequire, registerHooks } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const target = '0.4.0-rc.1'
const nativePrefix = 'node-addon-require-builtin-'
const linkedSeektty = /\/v11\/links\/@\/seektty\/[^/]+\/[^/]+\/node_modules\/seektty\//iu
const generated = /^@deepseek-ai\/(dsh-web|dsh-file-reference)\/0\.4\.0-rc\.1\/[^/]+\/node_modules\/@deepseek-ai\/\1\/lib\/typert\.(?:host|remote-client)\.js$/u

// Keep the preload out of tools, pnpm and other programs started by dsh.
const option = '--import=' + import.meta.url
const options = process.env.NODE_OPTIONS
if (options?.split(/\s+/u).includes(option)) {
  const remaining = options.startsWith(option)
    ? options.slice(option.length).trimStart()
    : options.replace(' ' + option, '')
  if (remaining) process.env.NODE_OPTIONS = remaining
  else delete process.env.NODE_OPTIONS
}

// Harness registers linked Profile packages under their native directory.
// A reinstalled pnpm link can retain an 8.3 alias instead. Use the registered
// spelling before this module becomes the parent of a Host service import.
function linkedProfileURL(href: string) {
  if (process.platform !== 'win32' || !href.startsWith('file:') || !linkedSeektty.test(href)) return href
  const url = new URL(href)
  if (!linkedSeektty.test(url.pathname)) return href
  try {
    const actual = pathToFileURL(realpathSync.native(url))
    if (!linkedSeektty.test(actual.pathname)) return href
    url.pathname = actual.pathname
    return url.href
  } catch {
    return href
  }
}

function install(entry: string) {
  // Windows shims can use an 8.3 TEMP alias while dependency junctions
  // resolve to long names. Compare URLs under the same physical store.
  let cli: string
  try { cli = realpathSync.native(entry) } catch { return }
  const url = pathToFileURL(cli).href
  const marker = '/v11/links/'
  const index = url.lastIndexOf(marker)
  if (index === -1 || !url.endsWith('/node_modules/@deepseek-ai/dsh/lib/bin.js')) return
  const root = url.slice(0, index + marker.length)
  const host = JSON.parse(readFileSync(join(dirname(cli), '../package.json'), 'utf8'))
  if (host.name !== '@deepseek-ai/dsh' || host.version !== target) return

  function nativeBinding(specifier: string, parentURL: string) {
    const owner = createRequire(cli).resolve('node-addon-require-builtin/package.json')
    const fromOwner = createRequire(owner)
    const loader = fromOwner.resolve('node-addon-native-custom-loader')
    if (parentURL !== pathToFileURL(realpathSync.native(loader)).href) return
    const pkg = JSON.parse(readFileSync(owner, 'utf8'))
    if (pkg.name !== 'node-addon-require-builtin' || pkg.version !== '0.1.10'
      || pkg.optionalDependencies?.[specifier] !== pkg.version) return
    return fromOwner.resolve(specifier)
  }

  registerHooks({
    resolve(specifier, context, nextResolve) {
      let parent = context.parentURL
      if ((specifier !== 'zod' && !specifier.startsWith(nativePrefix)) || !parent?.startsWith('file:')) {
        const result = nextResolve(specifier, context)
        const url = linkedProfileURL(result.url)
        return url === result.url ? result : { ...result, url }
      }
      try {
        return nextResolve(specifier, context)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'MODULE_NOT_FOUND' && code !== 'ERR_MODULE_NOT_FOUND') throw error
        // Junction targets can themselves retain an alias. Only canonicalize
        // after ordinary resolution fails, without changing the import URL.
        if (process.platform === 'win32') {
          if (parent.includes('?') || parent.includes('#')) throw error
          try { parent = pathToFileURL(realpathSync.native(new URL(parent))).href } catch { throw error }
        }
        if (!parent.startsWith(root)) throw error
        if (specifier === 'zod' && generated.test(parent.slice(root.length))) {
          // Both generated modules already import this Host protocol, which
          // declares zod. Keep the ESM import condition instead of loading CJS.
          const protocol = nextResolve('@deepseek-ai/dsh-typert-protocol/remote-info', context)
          return nextResolve(specifier, { ...context, parentURL: protocol.url })
        }
        if (specifier.startsWith(nativePrefix) && parent.endsWith('/node-addon-native-custom-loader/lib/index.js')) {
          const binding = nativeBinding(specifier, parent)
          if (binding) return nextResolve(binding, context)
        }
        throw error
      }
    },
  })
}

if (process.argv[1]) install(process.argv[1])
