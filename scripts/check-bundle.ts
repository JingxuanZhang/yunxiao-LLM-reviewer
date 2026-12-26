import * as crypto from 'crypto'
import * as fs from 'fs'
import * as path from 'path'
import {
    REPO_ROOT,
    buildAllPacks,
    type LoadedPack
} from './lib/rule-packs'

const EXTERNAL_REFERENCE_PATTERNS: Array<{name: string; pattern: RegExp}> = [
    {
        name: 'external relative review-rules path',
        pattern: /['"](?:\.\.[\\/])+review-rules/
    },
    {
        name: 'path.resolve/path.join review-rules access',
        pattern: /path\.(?:resolve|join)\s*\([^\n]{0,240}review-rules/
    },
    {
        name: 'file read of review-rules path',
        pattern:
            /(?:readFileSync|readFile|createReadStream)\s*\([^\n]{0,300}review-rules/
    },
    {
        name: 'require/import of review-rules module',
        pattern:
            /(?:require\s*\(\s*|import\s*\(\s*|from\s+)['"][^'"\n]*review-rules/
    }
]

export interface BundleCheckOptions {
    bundlePath?: string
    root?: string
}

export interface BundleCheckResult {
    ok: boolean
    bundlePath: string
    sha256: string
    checkedPacks: Array<{
        id: string
        version: string
        specVersion: string
        specSha256: string
        ruleCount: number
        promptHash: string
    }>
    issues: string[]
}

function sha256(content: string | Buffer): string {
    return crypto.createHash('sha256').update(content).digest('hex')
}

export function checkBundleContent(
    bundleContent: string,
    packs: LoadedPack[]
): string[] {
    const issues: string[] = []
    if (packs.length === 0) {
        issues.push('没有可校验的规则包')
    }
    for (const {name, pattern} of EXTERNAL_REFERENCE_PATTERNS) {
        if (pattern.test(bundleContent)) {
            issues.push(`构建产物运行期可能依赖外部 review-rules: ${name}`)
        }
    }
    for (const pack of packs) {
        const prefix = `[${pack.manifest.id}@${pack.manifest.version}]`
        if (!bundleContent.includes(pack.manifest.id)) {
            issues.push(`${prefix} 缺少规则包 ID`)
        }
        const specRef = pack.manifest.specRef
        if (!bundleContent.includes(specRef.version)) {
            issues.push(`${prefix} 缺少规范版本 ${specRef.version}`)
        }
        if (!bundleContent.includes(specRef.sha256)) {
            issues.push(`${prefix} 缺少规范哈希 ${specRef.sha256}`)
        }
        if (!bundleContent.includes(specRef.document)) {
            issues.push(`${prefix} 缺少规范文档引用 ${specRef.document}`)
        }
        if (!bundleContent.includes(pack.promptHash)) {
            issues.push(`${prefix} 缺少提示词哈希 ${pack.promptHash}`)
        }
        const escapedPrompt = JSON.stringify(pack.renderedPrompt).slice(1, -1)
        if (!bundleContent.includes(escapedPrompt)) {
            issues.push(`${prefix} 缺少嵌入的提示词正文`)
        }
        for (const rule of pack.rules) {
            if (!bundleContent.includes(rule.ruleId)) {
                issues.push(`${prefix} 缺少规则 ruleId: ${rule.ruleId}`)
            }
        }
        if (pack.rules.length === 0) {
            issues.push(`${prefix} 规则列表为空`)
        }
    }
    return issues
}

export function validateBundle(
    options: BundleCheckOptions = {}
): BundleCheckResult {
    const root = options.root ?? REPO_ROOT
    const bundlePath =
        options.bundlePath ??
        path.join(root, 'yunxiao-review-step', 'dist', 'index.js')
    if (!fs.existsSync(bundlePath)) {
        return {
            ok: false,
            bundlePath,
            sha256: '',
            checkedPacks: [],
            issues: [`构建产物不存在: ${bundlePath}；请先执行 npm run build`]
        }
    }
    const bundleContent = fs.readFileSync(bundlePath, 'utf8')
    let packs: LoadedPack[]
    try {
        packs = buildAllPacks({
            root,
            writePrompt: false,
            writeGenerated: false
        }).packs
    } catch (error) {
        return {
            ok: false,
            bundlePath,
            sha256: sha256(bundleContent),
            checkedPacks: [],
            issues: [
                `加载规则包失败: ${
                    error instanceof Error ? error.message : String(error)
                }`
            ]
        }
    }
    const issues = checkBundleContent(bundleContent, packs)
    if (!packs.some(pack => pack.manifest.id === 'payment')) {
        issues.push('未找到默认启用的 payment 规则包')
    }
    return {
        ok: issues.length === 0,
        bundlePath,
        sha256: sha256(bundleContent),
        checkedPacks: packs.map(pack => ({
            id: pack.manifest.id,
            version: pack.manifest.version,
            specVersion: pack.manifest.specRef.version,
            specSha256: pack.manifest.specRef.sha256,
            ruleCount: pack.rules.length,
            promptHash: pack.promptHash
        })),
        issues
    }
}

interface CliOptions {
    bundlePath?: string
    root: string
    json: boolean
    help: boolean
}

function parseArgs(argv: string[]): CliOptions {
    const options: CliOptions = {
        root: REPO_ROOT,
        json: false,
        help: false
    }
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i]
        if (arg === '--bundle' && argv[i + 1]) {
            options.bundlePath = path.resolve(argv[++i])
        } else if (arg.startsWith('--bundle=')) {
            options.bundlePath = path.resolve(arg.slice('--bundle='.length))
        } else if (arg === '--root' && argv[i + 1]) {
            options.root = path.resolve(argv[++i])
        } else if (arg.startsWith('--root=')) {
            options.root = path.resolve(arg.slice('--root='.length))
        } else if (arg === '--json') {
            options.json = true
        } else if (arg === '--help' || arg === '-h') {
            options.help = true
        }
    }
    return options
}

function printHelp(): void {
    process.stdout.write(
        [
            'Usage: ts-node scripts/check-bundle.ts [options]',
            '',
            'Options:',
            '  --bundle <path>  待校验的构建产物（默认 dist/index.js）',
            '  --root <dir>     仓库根目录（默认自动推导）',
            '  --json           输出 JSON 结果',
            '  --help           显示帮助',
            ''
        ].join('\n')
    )
}

function main(): number {
    const options = parseArgs(process.argv.slice(2))
    if (options.help) {
        printHelp()
        return 0
    }
    const result = validateBundle({
        bundlePath: options.bundlePath,
        root: options.root
    })
    if (options.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    } else if (result.ok) {
        process.stdout.write(
            `步骤包嵌入校验通过: ${result.bundlePath} sha256=${result.sha256}\n`
        )
        for (const pack of result.checkedPacks) {
            process.stdout.write(
                `  - ${pack.id}@${pack.version} rules=${pack.ruleCount} promptHash=${pack.promptHash} spec=${pack.specVersion}/${pack.specSha256}\n`
            )
        }
    } else {
        process.stderr.write(
            `步骤包嵌入校验失败: ${result.bundlePath} sha256=${result.sha256}\n`
        )
        for (const issue of result.issues) {
            process.stderr.write(`  - ${issue}\n`)
        }
    }
    return result.ok ? 0 : 1
}

if (require.main === module) {
    process.exitCode = main()
}

export {main, parseArgs}
