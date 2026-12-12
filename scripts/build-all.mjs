import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const require = createRequire(import.meta.url)
const LIBSODIUM_CJS_ENTRY = require.resolve('libsodium-wrappers')
// ESM 产物中内联的 CJS 依赖（libsodium 通过 require('crypto') 获取随机数）需要真实的 require，否则宿主加载时报 No secure random number generator found
const NODE_ESM_REQUIRE_BANNER = { js: "import { createRequire as __gatCreateRequire } from 'node:module';\nimport { fileURLToPath as __gatFileURLToPath } from 'node:url';\nimport { dirname as __gatDirname } from 'node:path';\nconst require = __gatCreateRequire(import.meta.url);\nconst __filename = __gatFileURLToPath(import.meta.url);\nconst __dirname = __gatDirname(__filename);" }

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, '..')
const RELEASE_DIR = join(ROOT, 'release')
const DSH_PKG_DIR = join(ROOT, 'packages', 'dsh')
const HANAKO_SRC_DIR = join(ROOT, 'packages', 'hanako')
const HANAKO_DIST_DIR = join(ROOT, 'dist', 'hanako', 'github-actions-manager')

const HANA_SEED_TAR = 'C:\\Program Files\\HanaAgent\\resources\\seed\\server-app-1.6.19-beta.tar.gz'

async function sha256File(filePath) {
  const bytes = await readFile(filePath)
  return createHash('sha256').update(bytes).digest('hex')
}

async function buildDshPlugin() {
  const libDir = join(DSH_PKG_DIR, 'lib')
  await rm(libDir, { recursive: true, force: true })
  await mkdir(join(libDir, 'types', 'client'), { recursive: true })

  // 1. 构建 DSH Host 端入口（打包 @gat/core、libsodium、yaml、fflate、zod，外置 undici 与 node 内置模块）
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

  // 2. 构建 DSH Web Client 端入口：编译为 CJS 主体后包裹为 DSH 客户端模块系统规定的 window.__ModuleLoader__.load 惰性工厂格式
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

  // 生成标准 npm .tgz 安装包
  execFileSync('tar', [
    '-czf',
    join(RELEASE_DIR, 'dsh-plugin-github-actions-1.0.0.tgz'),
    '--transform=s,^,package/,',
    '-C',
    DSH_PKG_DIR,
    'package.json',
    'cordis.patch.yml',
    'icon.svg',
    'README.md',
    'lib',
  ]).toString()
}

async function extractHanaSdkIntoApp(appDir) {
  const tempDir = join(ROOT, 'dist', '.hana-sdk-extract')
  await rm(tempDir, { recursive: true, force: true })
  await mkdir(tempDir, { recursive: true })

  if (!existsSync(HANA_SEED_TAR)) {
    throw new Error(`未找到本机 HanaAgent SDK 种子包：${HANA_SEED_TAR}`)
  }

  execFileSync('tar', [
    '-zxf',
    HANA_SEED_TAR,
    '-C',
    tempDir,
    'skills2set/hana-app-creator/assets/sdk/hana-app-sdk.tgz',
  ])

  const sdkTgz = join(tempDir, 'skills2set', 'hana-app-creator', 'assets', 'sdk', 'hana-app-sdk.tgz')
  const unpackedDir = join(tempDir, 'unpacked')
  await mkdir(unpackedDir, { recursive: true })
  execFileSync('tar', ['-zxf', sdkTgz, '-C', unpackedDir])

  const sdkDist = join(unpackedDir, 'package', 'dist')
  await cp(sdkDist, join(appDir, 'sdk'), { recursive: true })
  await mkdir(join(appDir, 'ui', 'assets'), { recursive: true })
  await cp(join(sdkDist, 'ui.js'), join(appDir, 'ui', 'assets', 'sdk.js'))
  await rm(tempDir, { recursive: true, force: true })
}

async function buildHanakoApp() {
  await rm(HANAKO_DIST_DIR, { recursive: true, force: true })
  await mkdir(join(HANAKO_DIST_DIR, 'assets'), { recursive: true })
  await mkdir(join(HANAKO_DIST_DIR, 'ui', 'assets'), { recursive: true })

  await extractHanaSdkIntoApp(HANAKO_DIST_DIR)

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

  // 打包为标准 ZIP 归档（使用 Windows 内置 tar -a -cf 生成 .zip）
  const zipOutput = join(RELEASE_DIR, 'github-actions-manager-hanako-1.0.0.zip')
  await rm(zipOutput, { force: true })
  execFileSync('tar', [
    '-a',
    '-cf',
    zipOutput,
    '-C',
    dirname(HANAKO_DIST_DIR),
    'github-actions-manager',
  ])
}

async function main() {
  const dshOnly = process.argv.includes('--dsh-only')
  await mkdir(RELEASE_DIR, { recursive: true })

  // Windows BSD tar 不一定支持 --transform，统一改用先组装 staging 目录再 tar 打包，跨平台 100% 稳定
  await buildDshPluginPortable()
  if (!dshOnly) {
    await buildHanakoApp()
  }

  const files = await readdir(RELEASE_DIR)
  const sumLines = []
  for (const name of files.sort()) {
    if (name === 'SHA256SUMS.txt') {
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

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
