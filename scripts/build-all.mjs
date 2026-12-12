import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { zipSync } from 'fflate'

const require = createRequire(import.meta.url)
const LIBSODIUM_CJS_ENTRY = require.resolve('libsodium-wrappers')
// ESM 产物中内联的 CJS 依赖（libsodium 通过 require('crypto') 获取随机数）需要真实的 require，否则宿主加载时报 No secure random number generator found
const NODE_ESM_REQUIRE_BANNER = {
  js: "import { createRequire as __gatCreateRequire } from 'node:module';\nimport { fileURLToPath as __gatFileURLToPath } from 'node:url';\nimport { dirname as __gatDirname } from 'node:path';\nconst require = __gatCreateRequire(import.meta.url);\nconst __filename = __gatFileURLToPath(import.meta.url);\nconst __dirname = __gatDirname(__filename);",
}

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, '..')
const RELEASE_DIR = join(ROOT, 'release')
const DSH_PKG_DIR = join(ROOT, 'packages', 'dsh')
const HANAKO_SRC_DIR = join(ROOT, 'packages', 'hanako')
const HANAKO_VENDOR_SDK_DIR = join(ROOT, 'vendor', 'hana-sdk')
const HANAKO_DIST_DIR = join(ROOT, 'dist', 'hanako', 'github-actions-manager')

async function sha256File(filePath) {
  const bytes = await readFile(filePath)
  return createHash('sha256').update(bytes).digest('hex')
}

// 校验并复制仓库内固定版本的官方 @hana/app-sdk 运行时文件，不依赖本机 Hanako 安装目录
async function installVendoredHanaSdk(appDir) {
  const provenancePath = join(HANAKO_VENDOR_SDK_DIR, 'SDK_PROVENANCE.json')
  const provenance = JSON.parse(await readFile(provenancePath, 'utf8'))

  for (const [relPath, expectedSha256] of Object.entries(provenance.files)) {
    const absPath = join(HANAKO_VENDOR_SDK_DIR, ...relPath.split('/'))
    const actualSha256 = await sha256File(absPath)
    if (actualSha256 !== expectedSha256) {
      throw new Error(`Vendored Hana SDK 校验失败：${relPath}（期望 ${expectedSha256}，实际 ${actualSha256}）`)
    }
  }

  await mkdir(join(appDir, 'sdk', 'app-contract'), { recursive: true })
  await cp(join(HANAKO_VENDOR_SDK_DIR, 'dist', 'app-contract'), join(appDir, 'sdk', 'app-contract'), { recursive: true })
  await cp(join(HANAKO_VENDOR_SDK_DIR, 'LICENSE'), join(appDir, 'sdk', 'LICENSE'))
  await mkdir(join(appDir, 'ui', 'assets'), { recursive: true })
  await cp(join(HANAKO_VENDOR_SDK_DIR, 'dist', 'ui.js'), join(appDir, 'ui', 'assets', 'sdk.js'))
}

// 使用纯 Node + fflate 生成标准跨平台 ZIP（Windows / Linux 均使用 POSIX 路径分隔符）
async function createZipFromDirectory(sourceDir, rootEntryName, zipOutputPath) {
  const entries = {}

  async function collectDir(currentDir, relPrefix) {
    const dirents = await readdir(currentDir, { withFileTypes: true })
    dirents.sort((a, b) => a.name.localeCompare(b.name))
    for (const dirent of dirents) {
      const fullPath = join(currentDir, dirent.name)
      const relPosix = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name
      if (dirent.isDirectory()) {
        await collectDir(fullPath, relPosix)
      } else if (dirent.isFile()) {
        entries[`${rootEntryName}/${relPosix}`] = new Uint8Array(await readFile(fullPath))
      }
    }
  }

  await collectDir(sourceDir, '')
  const zipped = zipSync(entries, { level: 6 })
  await writeFile(zipOutputPath, zipped)
}

async function buildHanakoApp() {
  await rm(HANAKO_DIST_DIR, { recursive: true, force: true })
  await mkdir(join(HANAKO_DIST_DIR, 'assets'), { recursive: true })
  await mkdir(join(HANAKO_DIST_DIR, 'ui', 'assets'), { recursive: true })

  await installVendoredHanaSdk(HANAKO_DIST_DIR)

  await cp(join(HANAKO_SRC_DIR, 'manifest.json'), join(HANAKO_DIST_DIR, 'manifest.json'))
  await cp(join(HANAKO_SRC_DIR, 'assets', 'icon.svg'), join(HANAKO_DIST_DIR, 'assets', 'icon.svg'))
  await cp(join(HANAKO_SRC_DIR, 'ui', 'dashboard.html'), join(HANAKO_DIST_DIR, 'ui', 'dashboard.html'))
  await cp(join(HANAKO_SRC_DIR, 'ui', 'widget.html'), join(HANAKO_DIST_DIR, 'ui', 'widget.html'))
  await cp(join(HANAKO_SRC_DIR, 'ui', 'assets', 'cover.svg'), join(HANAKO_DIST_DIR, 'ui', 'assets', 'cover.svg'))
  await cp(join(HANAKO_SRC_DIR, 'ui', 'assets', 'nav-icon.svg'), join(HANAKO_DIST_DIR, 'ui', 'assets', 'nav-icon.svg'))
  await writeFile(
    join(HANAKO_DIST_DIR, 'README.md'),
    '# GitHub Actions Manager (Hana v2 App)\n\nInstall via Hana App Manager or copy to `<HANA_HOME>/apps/github-actions-manager/`.\n',
    'utf8',
  )

  // 1. 构建 Hanako 后端入口 index.js（内联 @gat/core 与 libsodium-wrappers，保留本地相对 SDK 引用）
  await build({
    entryPoints: [join(HANAKO_SRC_DIR, 'src', 'server.ts')],
    outfile: join(HANAKO_DIST_DIR, 'index.js'),
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    banner: NODE_ESM_REQUIRE_BANNER,
    external: ['./sdk/app-contract/server-client.js', 'node:*'],
    alias: {
      '@gat/core': join(ROOT, 'packages', 'core', 'src', 'index.ts'),
      'libsodium-wrappers': LIBSODIUM_CJS_ENTRY,
    },
  })

  // 2. 构建 Hanako WebView 前端脚本 ui/assets/app.js（内联 React 与 @gat/ui，保留本地 ./sdk.js 引用）
  await build({
    entryPoints: [join(HANAKO_SRC_DIR, 'src', 'ui-entry.tsx')],
    outfile: join(HANAKO_DIST_DIR, 'ui', 'assets', 'app.js'),
    bundle: true,
    platform: 'browser',
    target: 'es2022',
    format: 'esm',
    jsx: 'automatic',
    minify: true,
    external: ['./sdk.js'],
    alias: {
      '@gat/core': join(ROOT, 'packages', 'core', 'src', 'index.ts'),
      '@gat/ui': join(ROOT, 'packages', 'ui', 'src', 'index.ts'),
    },
  })

  const zipName = 'github-actions-manager-hanako-1.0.0.zip'
  const zipOutput = join(RELEASE_DIR, zipName)
  await rm(zipOutput, { force: true })
  await createZipFromDirectory(HANAKO_DIST_DIR, 'github-actions-manager', zipOutput)

  const zipDigest = await sha256File(zipOutput)
  await writeFile(join(RELEASE_DIR, `${zipName}.sha256`), `${zipDigest}  ${zipName}\n`, 'utf8')
}

async function buildDshPluginPortable() {
  const libDir = join(DSH_PKG_DIR, 'lib')
  await rm(libDir, { recursive: true, force: true })
  await mkdir(join(libDir, 'types', 'client'), { recursive: true })

  await build({
    entryPoints: [join(DSH_PKG_DIR, 'src', 'index.ts')],
    outfile: join(libDir, 'index.js'),
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    sourcemap: true,
    banner: NODE_ESM_REQUIRE_BANNER,
    external: ['undici', 'node:*'],
    alias: {
      '@gat/core': join(ROOT, 'packages', 'core', 'src', 'index.ts'),
      'libsodium-wrappers': LIBSODIUM_CJS_ENTRY,
    },
  })

  const clientResult = await build({
    entryPoints: [join(DSH_PKG_DIR, 'src', 'client', 'index.tsx')],
    bundle: true,
    write: false,
    platform: 'browser',
    target: 'es2022',
    format: 'cjs',
    jsx: 'automatic',
    external: ['react', 'react-dom', 'react/jsx-runtime'],
    alias: {
      '@gat/core': join(ROOT, 'packages', 'core', 'src', 'index.ts'),
      '@gat/ui': join(ROOT, 'packages', 'ui', 'src', 'index.ts'),
    },
  })

  const rawCjs = clientResult.outputFiles[0].text
  const wrappedLazyClient = [
    'window.__ModuleLoader__.load({',
    '  id: "dsh-plugin-github-actions",',
    '  factory: (require) => {',
    '    var module = { exports: {} };',
    '    var exports = module.exports;',
    '    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });',
    rawCjs,
    '    return module.exports;',
    '  }',
    '});',
    '',
  ].join('\n')

  await writeFile(join(libDir, 'client.js'), wrappedLazyClient, 'utf8')
  await writeFile(
    join(libDir, 'types', 'index.d.ts'),
    'export declare const name = "github-actions-manager";\nexport declare const inject: string[];\nexport declare function apply(ctx: unknown): void;\n',
    'utf8',
  )
  await writeFile(
    join(libDir, 'types', 'client', 'index.d.ts'),
    'export declare const name = "github-actions-manager-client";\nexport declare const inject: string[];\nexport declare function apply(ctx: unknown): void;\n',
    'utf8',
  )
  await writeFile(
    join(DSH_PKG_DIR, 'README.md'),
    '# dsh-plugin-github-actions\n\nGitHub Actions Manager bundle for DeepSeek Harness (DSH).\n\nInstall into a profile:\n\n```sh\ndsh plugin --profile default add ./dsh-plugin-github-actions-1.0.0.tgz\n```\n',
    'utf8',
  )

  const stagingRoot = join(ROOT, 'dist', 'dsh-pack')
  const pkgStage = join(stagingRoot, 'package')
  await rm(stagingRoot, { recursive: true, force: true })
  await mkdir(pkgStage, { recursive: true })
  await cp(join(DSH_PKG_DIR, 'package.json'), join(pkgStage, 'package.json'))
  await cp(join(DSH_PKG_DIR, 'cordis.patch.yml'), join(pkgStage, 'cordis.patch.yml'))
  await cp(join(DSH_PKG_DIR, 'icon.svg'), join(pkgStage, 'icon.svg'))
  await cp(join(DSH_PKG_DIR, 'README.md'), join(pkgStage, 'README.md'))
  await cp(libDir, join(pkgStage, 'lib'), { recursive: true })

  const tgzOut = join(RELEASE_DIR, 'dsh-plugin-github-actions-1.0.0.tgz')
  await rm(tgzOut, { force: true })
  execFileSync('tar', ['-czf', tgzOut, '-C', stagingRoot, 'package'])
}

async function main() {
  const dshOnly = process.argv.includes('--dsh-only')
  const hanakoOnly = process.argv.includes('--hanako-only')
  if (dshOnly && hanakoOnly) {
    throw new Error('不能同时指定 --dsh-only 和 --hanako-only')
  }

  await mkdir(RELEASE_DIR, { recursive: true })

  if (!hanakoOnly) {
    await buildDshPluginPortable()
  }
  if (!dshOnly) {
    await buildHanakoApp()
  }

  const files = await readdir(RELEASE_DIR)
  const sumLines = []
  for (const name of files.sort()) {
    if (name === 'SHA256SUMS.txt' || name.endsWith('.sha256')) {
      continue
    }
    const full = join(RELEASE_DIR, name)
    const info = await stat(full)
    if (info.isFile()) {
      const digest = await sha256File(full)
      sumLines.push(`${digest}  ${name}`)
    }
  }
  await writeFile(join(RELEASE_DIR, 'SHA256SUMS.txt'), `${sumLines.join('\n')}\n`, 'utf8')
  console.log('Build completed successfully:')
  for (const line of sumLines) {
    console.log(`  ${line}`)
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
