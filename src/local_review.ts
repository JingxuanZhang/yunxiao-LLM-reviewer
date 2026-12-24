import {execFileSync} from 'child_process'
import * as fs from 'fs'
import * as path from 'path'
import process from 'process'
import {DEFAULT_CONFIG_PATH} from './config'
import {parseUnifiedDiffToChangedFiles} from './code_review_patch'
import {runReviewOnChangedFiles} from './code_review'
import {LlmChat} from './llm_chat'
import {IParams, parseParams} from './params'
import {
    createLocalRepoProvider,
    createNoneRepoProvider,
    RepoFileProvider
} from './repo_provider'
import {renderJsonReport, renderMarkdownReport} from './report'
import type {ContextMode, MrInfo, ReviewReport} from './types'
import {configError} from './util/errors'
import {setDefaultLogSink} from './util/logger'

export interface LocalReviewCliOptions {
    repo: string
    repoExplicit: boolean
    base: string
    head: string
    diffFile?: string
    packs: string[]
    ignore: string[]
    knowledge: string[]
    config: string
    configExplicit: boolean
    out?: string
    format: 'markdown' | 'json'
    contextMode?: ContextMode
    strict: boolean
    modelName?: string
    apiKey?: string
    baseUrl?: string
    temperature?: number
    concurrency?: number
    help: boolean
}

export interface LocalReviewRunOptions extends LocalReviewCliOptions {
    llmChat?: LlmChat
    provider?: RepoFileProvider
    now?: () => Date
}

export interface LocalReviewOutcome {
    report: ReviewReport
    exitCode: number
    outputText: string
    status: string
}

function defaultOptions(): LocalReviewCliOptions {
    return {
        repo: process.cwd(),
        repoExplicit: false,
        base: 'main',
        head: 'HEAD',
        packs: ['payment'],
        ignore: [],
        knowledge: [],
        config: DEFAULT_CONFIG_PATH,
        configExplicit: false,
        format: 'markdown',
        strict: false,
        help: false
    }
}

function splitList(value: string): string[] {
    return value
        .split(/\r?\n|,/)
        .map(item => item.trim())
        .filter(item => item.length > 0)
}

export function parseLocalReviewArgs(argv: string[]): LocalReviewCliOptions {
    const options = defaultOptions()
    const readValue = (index: number, arg: string): string => {
        if (index + 1 >= argv.length) {
            throw new Error(`参数 ${arg} 缺少取值`)
        }
        return argv[index + 1]
    }
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i]
        if (arg === '--help' || arg === '-h') {
            options.help = true
        } else if (arg === '--strict') {
            options.strict = true
        } else if (arg === '--json') {
            options.format = 'json'
        } else if (arg === '--repo' || arg.startsWith('--repo=')) {
            options.repo =
                arg === '--repo'
                    ? readValue(i++, arg)
                    : arg.slice('--repo='.length)
            options.repoExplicit = true
        } else if (arg === '--base' || arg.startsWith('--base=')) {
            options.base =
                arg === '--base'
                    ? readValue(i++, arg)
                    : arg.slice('--base='.length)
        } else if (arg === '--head' || arg.startsWith('--head=')) {
            options.head =
                arg === '--head'
                    ? readValue(i++, arg)
                    : arg.slice('--head='.length)
        } else if (arg === '--diff-file' || arg.startsWith('--diff-file=')) {
            options.diffFile =
                arg === '--diff-file'
                    ? readValue(i++, arg)
                    : arg.slice('--diff-file='.length)
        } else if (arg === '--packs' || arg.startsWith('--packs=')) {
            options.packs = splitList(
                arg === '--packs'
                    ? readValue(i++, arg)
                    : arg.slice('--packs='.length)
            )
        } else if (arg === '--ignore' || arg.startsWith('--ignore=')) {
            const value =
                arg === '--ignore'
                    ? readValue(i++, arg)
                    : arg.slice('--ignore='.length)
            const resolved = path.resolve(value)
            if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
                const lines = fs
                    .readFileSync(resolved, 'utf8')
                    .split(/\r?\n/)
                    .map(line => line.trim())
                    .filter(line => line.length > 0 && !line.startsWith('#'))
                options.ignore.push(...lines)
            } else {
                options.ignore.push(value.trim())
            }
        } else if (arg === '--knowledge' || arg.startsWith('--knowledge=')) {
            options.knowledge.push(
                arg === '--knowledge'
                    ? readValue(i++, arg)
                    : arg.slice('--knowledge='.length)
            )
        } else if (arg === '--config' || arg.startsWith('--config=')) {
            options.config =
                arg === '--config'
                    ? readValue(i++, arg)
                    : arg.slice('--config='.length)
            options.configExplicit = true
        } else if (arg === '--out' || arg.startsWith('--out=')) {
            options.out =
                arg === '--out'
                    ? readValue(i++, arg)
                    : arg.slice('--out='.length)
        } else if (arg === '--format' || arg.startsWith('--format=')) {
            const value =
                arg === '--format'
                    ? readValue(i++, arg)
                    : arg.slice('--format='.length)
            if (value !== 'markdown' && value !== 'json') {
                throw new Error(`--format 只支持 markdown 或 json，当前: ${value}`)
            }
            options.format = value
        } else if (
            arg === '--context-mode' ||
            arg.startsWith('--context-mode=')
        ) {
            const value =
                arg === '--context-mode'
                    ? readValue(i++, arg)
                    : arg.slice('--context-mode='.length)
            if (value !== 'auto' && value !== 'single_shot') {
                throw new Error(
                    `--context-mode 只支持 auto 或 single_shot，当前: ${value}`
                )
            }
            options.contextMode = value
        } else if (arg === '--model' || arg.startsWith('--model=')) {
            options.modelName =
                arg === '--model'
                    ? readValue(i++, arg)
                    : arg.slice('--model='.length)
        } else if (arg === '--api-key' || arg.startsWith('--api-key=')) {
            options.apiKey =
                arg === '--api-key'
                    ? readValue(i++, arg)
                    : arg.slice('--api-key='.length)
        } else if (arg === '--base-url' || arg.startsWith('--base-url=')) {
            options.baseUrl =
                arg === '--base-url'
                    ? readValue(i++, arg)
                    : arg.slice('--base-url='.length)
        } else if (arg === '--temperature' || arg.startsWith('--temperature=')) {
            const value =
                arg === '--temperature'
                    ? readValue(i++, arg)
                    : arg.slice('--temperature='.length)
            const parsed = Number(value)
            if (Number.isFinite(parsed)) {
                options.temperature = parsed
            }
        } else if (arg === '--concurrency' || arg.startsWith('--concurrency=')) {
            const value =
                arg === '--concurrency'
                    ? readValue(i++, arg)
                    : arg.slice('--concurrency='.length)
            const parsed = Number(value)
            if (Number.isFinite(parsed)) {
                options.concurrency = parsed
            }
        }
    }
    return options
}

function printHelp(): void {
    process.stdout.write(
        [
            'Usage: npm run review:local -- [options]',
            '',
            'Options:',
            '  --repo <dir>               本地仓库路径（默认当前目录）',
            '  --base <ref>               base git ref（默认 main）',
            '  --head <ref>               head git ref（默认 HEAD）',
            '  --diff-file <file>         直接读取 unified diff 文件（fixture）',
            '  --packs <ids>              启用规则包，逗号/换行分隔（默认 payment）',
            '  --ignore <glob|file>       额外忽略 glob（可重复；文件则逐行读取）',
            '  --knowledge <path>         额外知识文档路径（可重复）',
            '  --config <path>            仓库规则配置路径（默认 .aliyun/code/code_review.yaml）',
            '  --out <file>               报告输出文件（默认 stdout）',
            '  --format <markdown|json>   报告格式（默认 markdown）',
            '  --json                     等价于 --format json',
            '  --context-mode <auto|single_shot>',
            '  --model <name> --api-key <key> --base-url <url> --temperature <n>',
            '  --strict                   模型不可用时返回非 0 退出码',
            '  --help                     显示帮助',
            ''
        ].join('\n')
    )
}

function readGitDiff(
    repoDir: string,
    base: string,
    head: string
): string {
    const args = [
        '-C',
        repoDir,
        'diff',
        '--no-color',
        '--unified=3',
        `${base}...${head}`
    ]
    try {
        return execFileSync('git', args, {
            encoding: 'utf8',
            maxBuffer: 50 * 1024 * 1024,
            stdio: ['ignore', 'pipe', 'pipe']
        })
    } catch {
        return execFileSync(
            'git',
            ['-C', repoDir, 'diff', '--no-color', '--unified=3', base, head],
            {
                encoding: 'utf8',
                maxBuffer: 50 * 1024 * 1024,
                stdio: ['ignore', 'pipe', 'pipe']
            }
        )
    }
}

function readGitRef(repoDir: string, ref: string): string {
    try {
        return execFileSync('git', ['-C', repoDir, 'rev-parse', ref], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore']
        }).trim()
    } catch {
        return ref
    }
}

function buildParams(options: LocalReviewCliOptions): IParams {
    const params = parseParams(process.env)
    params.rulePacks = options.packs
    params.configPath = options.config
    params.ignorePaths = options.ignore
    params.knowledgePaths = options.knowledge
    params.infraFailureMode = 'mark_unavailable'
    if (options.contextMode) {
        params.contextMode = options.contextMode
    }
    if (options.modelName) {
        params.modelName = options.modelName
    }
    if (options.apiKey !== undefined) {
        params.dashscopeApikey = options.apiKey
    }
    if (options.baseUrl) {
        params.aiBaseUrl = options.baseUrl
    }
    if (options.temperature !== undefined) {
        params.temperature = options.temperature
    }
    if (options.concurrency !== undefined) {
        params.concurrency = options.concurrency
    }
    return params
}

function readConfigText(
    options: LocalReviewCliOptions
): {configText: string | null; displayPath: string} {
    const configPath = options.config || DEFAULT_CONFIG_PATH
    const normalized = configPath.replace(/\\/g, '/')
    if (path.isAbsolute(configPath)) {
        if (fs.existsSync(configPath)) {
            return {
                configText: fs.readFileSync(configPath, 'utf8'),
                displayPath: normalized
            }
        }
        if (options.configExplicit) {
            throw configError(`仓库规则配置文件不存在: ${configPath}`)
        }
        return {configText: null, displayPath: normalized}
    }
    const candidatePaths = [
        path.resolve(options.repo, normalized),
        path.resolve(process.cwd(), normalized)
    ]
    for (const candidate of candidatePaths) {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            return {
                configText: fs.readFileSync(candidate, 'utf8'),
                displayPath: normalized
            }
        }
    }
    if (options.configExplicit) {
        throw configError(`仓库规则配置文件不存在: ${configPath}`)
    }
    return {configText: null, displayPath: normalized}
}

export async function runLocalReview(
    options: LocalReviewCliOptions,
    overrides: Partial<LocalReviewRunOptions> = {}
): Promise<LocalReviewOutcome> {
    const stderrSink = {
        info(message: string) {
            process.stderr.write(`${message}\n`)
        },
        warning(message: string) {
            process.stderr.write(`${message}\n`)
        },
        error(message: string) {
            process.stderr.write(`${message}\n`)
        },
        debug() {
            // no-op
        }
    }
    setDefaultLogSink(stderrSink)

    const repoExplicit = overrides.repoExplicit ?? options.repoExplicit
    const repoDir = path.resolve(overrides.repo ?? options.repo)
    const provider =
        overrides.provider ??
        (fs.existsSync(repoDir) &&
        fs.statSync(repoDir).isDirectory() &&
        (repoExplicit || !options.diffFile)
            ? createLocalRepoProvider(repoDir)
            : createNoneRepoProvider())

    const params = buildParams(options)
    const configRead = readConfigText(options)
    if (provider.kind !== 'none') {
        const viaProvider = await provider.readFile(configRead.displayPath)
        if (viaProvider !== null) {
            configRead.configText = viaProvider
        }
    }
    if (options.configExplicit && configRead.configText === null) {
        throw configError(
            `仓库规则配置文件不存在: ${configRead.displayPath}`
        )
    }
    params.configPath = configRead.displayPath

    let rawDiff: string
    if (options.diffFile) {
        rawDiff = fs.readFileSync(path.resolve(options.diffFile), 'utf8')
    } else {
        rawDiff = readGitDiff(repoDir, options.base, options.head)
    }
    const changedFiles = parseUnifiedDiffToChangedFiles(rawDiff)
    const mr: MrInfo = {
        orgId: params.orgId || '',
        repoId: 0,
        repoUrl: '',
        mrLocalId: 0,
        sourceBranch: options.head,
        targetBranch: options.base,
        fromCommitId:
            provider.kind === 'local'
                ? readGitRef(repoDir, options.base)
                : options.base,
        toCommitId:
            provider.kind === 'local'
                ? readGitRef(repoDir, options.head)
                : options.head,
        fromPatchSetId: '',
        toPatchSetId: ''
    }
    const llmChat =
        overrides.llmChat ??
        new LlmChat({
            apiKey: params.dashscopeApikey ?? '',
            modelName: params.modelName,
            baseUrl: params.aiBaseUrl,
            temperature: params.temperature,
            timeoutMs: params.llmTimeoutMs
        })
    const core = await runReviewOnChangedFiles({
        params,
        mr,
        triggerType: 'merge_request',
        changedFiles,
        provider,
        configText: configRead.configText,
        llmChat,
        runIdPrefix: 'local',
        now: overrides.now
    })
    const outputText =
        options.format === 'json'
            ? renderJsonReport(core.report)
            : renderMarkdownReport(core.report, {
                  reviewedFileCount: core.reviewedFileCount
              })
    if (options.out) {
        const target = path.resolve(options.out)
        fs.mkdirSync(path.dirname(target), {recursive: true})
        fs.writeFileSync(target, `${outputText}\n`, 'utf8')
    } else {
        process.stdout.write(`${outputText}\n`)
    }
    const hasConfigError = core.run.errors.some(
        error => error.category === 'config_error'
    )
    let exitCode = 0
    if (hasConfigError) {
        exitCode = 1
    } else if (options.strict && core.report.status === 'unavailable') {
        exitCode = 1
    }
    return {
        report: core.report,
        exitCode,
        outputText,
        status: core.report.status
    }
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
    let options: LocalReviewCliOptions
    try {
        options = parseLocalReviewArgs(argv)
    } catch (error) {
        process.stderr.write(
            `${error instanceof Error ? error.message : String(error)}\n`
        )
        return 1
    }
    if (options.help) {
        printHelp()
        return 0
    }
    try {
        const outcome = await runLocalReview(options)
        return outcome.exitCode
    } catch (error) {
        process.stderr.write(
            `本地审查失败: ${
                error instanceof Error ? error.message : String(error)
            }\n`
        )
        return 1
    }
}

if (require.main === module) {
    main()
        .then(code => {
            process.exitCode = code
        })
        .catch(error => {
            process.stderr.write(`${String(error)}\n`)
            process.exitCode = 1
        })
}
