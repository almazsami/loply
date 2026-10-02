// Builds the checkout page into dist/: index.html and assets/ (served by the backend at /m/).
// Bun's own bundler: no extra build tool next to a page that asks for signatures.
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const root = import.meta.dir
const dist = join(root, 'dist')
rmSync(dist, { recursive: true, force: true })
mkdirSync(join(dist, 'assets'), { recursive: true })

const result = await Bun.build({
  entrypoints: [join(root, 'src/main.ts')],
  outdir: join(dist, 'assets'),
  target: 'browser',
  minify: true,
  naming: '[name].[ext]',
})
if (!result.success) {
  for (const log of result.logs) console.error(log)
  process.exit(1)
}
copyFileSync(join(root, 'static/styles.css'), join(dist, 'assets/styles.css'))
// A content fingerprint in each asset URL: a new build reaches every payer at once, despite caches.
const fingerprint = (file: string) => new Bun.CryptoHasher('sha256').update(readFileSync(join(dist, 'assets', file))).digest('hex').slice(0, 12)
const html = readFileSync(join(root, 'static/index.html'), 'utf8')
  .replace('/m/assets/main.js', `/m/assets/main.js?v=${fingerprint('main.js')}`)
  .replace('/m/assets/styles.css', `/m/assets/styles.css?v=${fingerprint('styles.css')}`)
writeFileSync(join(dist, 'index.html'), html)
copyFileSync(join(root, 'static/elephant.svg'), join(dist, 'assets/elephant.svg'))
console.log(`checkout built: ${result.outputs.map((o) => o.path.replace(`${root}/`, '')).join(', ')}`)
