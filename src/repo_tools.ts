import {createIgnoreMatcher, matchGlobPattern, normalizeRepoPath} from './ignore'
import type {IgnoreMatcher} from './ignore'
import {renderRuleFullMarkdown} from './prompt_compose'
import type {RepoFileProvider} from './repo_provider'
import type {ReviewConfig, RulePack, ToolTraceEntry} from './types'

export interface RepoRule {
    ruleId: string
    defaultRisk: string
    specClause: string
    title: string
    ruleText: string
    why: string
    checks?: string[]
    antiPatterns?: string[]
    suggestions?: string[]
    promptGroup?: string
}

const BINARY_EXTENSIONS = new Set([
    'png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'bmp', 'svg',
    'pdf', 'zip', 'tar', 'gz', '7z', 'rar', 'jar', 'class',
    'exe', 'dll', 'so', 'dylib', 'bin', 'o', 'a',
    'woff', 'woff2', 'ttf', 'eot', 'mp3', 'mp4', 'mov', 'avi',
    'sqlite', 'db', 'lock'
])

export interface RepoToolsOptions {
    provider: RepoFileProvider
    config: ReviewConfig
    ignoreMatcher?: IgnoreMatcher
    rulePack?: RulePack
    selectedRuleIds?: string[]
    toolTrace?: ToolTraceEntry[]
    warn?: (message: string) => void
    now?: () => number
}

export interface ToolCallResult {
    content: string
    trace: ToolTraceEntry
}

export interface ToolExecutionContext {
    budgetExhausted: boolean
    calls: number
    readBytes: number
    loadedOnDemandRuleIds: string[]
}

function normalizeToolPath(rawPath: unknown): string | null {
    if (typeof rawPath !== 'string') {
        return null
    }
    let value = rawPath.trim().replace(/\\/g, '/')
    if (value.startsWith('./')) {
        value = value.slice(2)
    }
    if (value === '.' || value === '') {
        return ''
    }
    if (
        value.startsWith('/') ||
        /^[A-Za-z]:/.test(value) ||
        value.includes('\0')
    ) {
        return null
    }
    const segments = value.split('/').filter(Boolean)
    if (segments.some(segment => segment === '..')) {
        return null
    }
    return segments.join('/')
}

function isBinaryPath(filePath: string): boolean {
    const ext = filePath.includes('.')
        ? filePath.slice(filePath.lastIndexOf('.') + 1).toLowerCase()
        : ''
    return BINARY_EXTENSIONS.has(ext)
}

function looksBinaryContent(content: string): boolean {
    if (content.includes('\u0000')) {
        return true
    }
    const sample = content.slice(0, 4096)
    if (sample.length === 0) {
        return false
    }
    let nonText = 0
    for (let i = 0; i < sample.length; i++) {
        const code = sample.charCodeAt(i)
        if (code < 9 || (code > 13 && code < 32)) {
            nonText++
        }
    }
    return nonText / sample.length > 0.1
}

function truncateBytes(text: string, maxBytes: number): string {
    const buffer = Buffer.from(text, 'utf8')
    if (buffer.length <= maxBytes) {
        return text
    }
    return buffer.slice(0, Math.max(0, maxBytes)).toString('utf8')
}

export class RepoTools {
    private readonly provider: RepoFileProvider
    private readonly config: ReviewConfig
    private readonly ignoreMatcher: IgnoreMatcher
    private readonly rulePack?: RulePack
    private readonly selectedRuleIds: Set<string>
    private readonly trace: ToolTraceEntry[]
    private readonly warnFn?: (message: string) => void
    private readonly now: () => number
    private calls = 0
    private readBytes = 0
    private budgetExhausted = false
    private loadedOnDemandRuleIds: string[] = []

    constructor(options: RepoToolsOptions) {
        this.provider = options.provider
        this.config = options.config
        this.ignoreMatcher =
            options.ignoreMatcher ??
            createIgnoreMatcher({
                stepPatterns: options.config.ignorePaths,
                warn: options.warn
            })
        this.rulePack = options.rulePack
        this.selectedRuleIds = new Set(options.selectedRuleIds ?? [])
        this.trace = options.toolTrace ?? []
        this.warnFn = options.warn
        this.now = options.now ?? (() => Date.now())
    }

    getTrace(): ToolTraceEntry[] {
        return this.trace
    }

    getContext(): ToolExecutionContext {
        return {
            budgetExhausted: this.budgetExhausted,
            calls: this.calls,
            readBytes: this.readBytes,
            loadedOnDemandRuleIds: [...this.loadedOnDemandRuleIds]
        }
    }

    isDenied(filePath: string): boolean {
        const normalized = normalizeRepoPath(filePath)
        if (!normalized) {
            return false
        }
        const segments = normalized.split('/')
        if (segments.includes('.git')) {
            return true
        }
        const denyPaths = this.config.toolPolicy?.denyPaths ?? []
        for (const pattern of denyPaths) {
            if (matchGlobPattern(normalized, pattern)) {
                return true
            }
        }
        return false
    }

    private record(
        tool: ToolTraceEntry['tool'],
        argsSummary: Record<string, unknown>,
        resultCount: number,
        bytes: number,
        status: ToolTraceEntry['status'],
        durationMs: number,
        error?: string
    ): ToolTraceEntry {
        const entry: ToolTraceEntry = {
            tool,
            argsSummary,
            resultCount,
            bytes,
            durationMs,
            status
        }
        if (error) {
            entry.error = error
        }
        this.trace.push(entry)
        return entry
    }

    private deniedTrace(
        tool: ToolTraceEntry['tool'],
        argsSummary: Record<string, unknown>,
        reason: string,
        start: number
    ): ToolCallResult {
        const content = `工具调用被拒绝: ${reason}`
        const trace = this.record(
            tool,
            argsSummary,
            0,
            Buffer.byteLength(content, 'utf8'),
            'denied',
            this.now() - start,
            reason
        )
        return {content, trace}
    }

    async execute(
        toolName: string,
        args: Record<string, unknown>
    ): Promise<ToolCallResult> {
        const start = this.now()
        const maxCalls = this.config.toolBudget?.maxCalls ?? 8
        if (this.calls >= maxCalls) {
            this.budgetExhausted = true
            const content = '工具调用预算已耗尽，停止继续调用工具，请基于已有上下文给出不确定说明。'
            const trace = this.record(
                (toolName as ToolTraceEntry['tool']) ?? 'read',
                this.summarizeArgs(args),
                0,
                Buffer.byteLength(content, 'utf8'),
                'budget_exhausted',
                this.now() - start,
                'maxCalls exceeded'
            )
            return {content, trace}
        }
        this.calls++
        switch (toolName) {
            case 'read':
                return this.readTool(args, start)
            case 'glob':
                return this.globTool(args, start)
            case 'grep':
                return this.grepTool(args, start)
            case 'list':
                return this.listTool(args, start)
            case 'load_rules':
                return this.loadRulesTool(args, start)
            default: {
                const content = `未知工具: ${toolName}`
                const trace = this.record(
                    'read',
                    this.summarizeArgs(args),
                    0,
                    Buffer.byteLength(content, 'utf8'),
                    'error',
                    this.now() - start,
                    'unknown_tool'
                )
                return {content, trace}
            }
        }
    }

    private summarizeArgs(args: Record<string, unknown>): Record<string, unknown> {
        const summary: Record<string, unknown> = {}
        for (const key of ['path', 'pattern', 'pathGlobs', 'startLine', 'endLine', 'ruleIds']) {
            if (args[key] !== undefined) {
                summary[key] = args[key]
            }
        }
        return summary
    }

    private async readTool(
        args: Record<string, unknown>,
        start: number
    ): Promise<ToolCallResult> {
        const normalized = normalizeToolPath(args.path)
        const argsSummary = this.summarizeArgs(args)
        if (!normalized) {
            return this.deniedTrace('read', argsSummary, 'path escapes repository root', start)
        }
        if (this.isDenied(normalized)) {
            return this.deniedTrace('read', argsSummary, `path denied: ${normalized}`, start)
        }
        if (isBinaryPath(normalized)) {
            return this.deniedTrace('read', argsSummary, `binary file denied: ${normalized}`, start)
        }
        const policy = this.config.toolPolicy
        if (policy?.allowRead === false) {
            return this.deniedTrace('read', argsSummary, 'read tool disabled', start)
        }
        const content = await this.provider.readFile(normalized)
        if (content === null) {
            const message = `文件不存在或无法读取: ${normalized}`
            const trace = this.record(
                'read',
                argsSummary,
                0,
                Buffer.byteLength(message, 'utf8'),
                'error',
                this.now() - start,
                'file_not_found'
            )
            return {content: message, trace}
        }
        if (looksBinaryContent(content)) {
            return this.deniedTrace('read', argsSummary, `binary content denied: ${normalized}`, start)
        }
        const lines = content.split('\n')
        const startLine =
            typeof args.startLine === 'number' && Number.isFinite(args.startLine)
                ? Math.max(1, Math.trunc(args.startLine))
                : 1
        const endLine =
            typeof args.endLine === 'number' && Number.isFinite(args.endLine)
                ? Math.max(startLine, Math.trunc(args.endLine))
                : lines.length
        const sliced = lines.slice(startLine - 1, endLine)
        let numbered = sliced
            .map((line, index) => `${startLine + index}: ${line}`)
            .join('\n')
        if (Buffer.byteLength(numbered, 'utf8') > policy.maxFileBytes) {
            numbered = `${truncateBytes(numbered, policy.maxFileBytes)}\n...[已截断]`
        }
        const remainingRead = Math.max(
            0,
            (this.config.toolBudget?.maxReadBytes ?? 524288) - this.readBytes
        )
        let status: ToolTraceEntry['status'] = 'ok'
        if (remainingRead <= 0) {
            this.budgetExhausted = true
            status = 'budget_exhausted'
            numbered = '读取字节预算已耗尽，请基于已有上下文给出不确定说明。'
        } else {
            const bytes = Buffer.byteLength(numbered, 'utf8')
            if (bytes > remainingRead) {
                numbered = `${truncateBytes(numbered, remainingRead)}\n...[读取字节预算耗尽]`
                this.readBytes += remainingRead
                this.budgetExhausted = true
                status = 'budget_exhausted'
            } else {
                this.readBytes += bytes
            }
        }
        const bytesOut = Buffer.byteLength(numbered, 'utf8')
        const trace = this.record(
            'read',
            {...argsSummary, startLine, endLine},
            sliced.length,
            bytesOut,
            status,
            this.now() - start,
            status === 'budget_exhausted' ? 'maxReadBytes exceeded' : undefined
        )
        return {content: numbered, trace}
    }

    private async globTool(
        args: Record<string, unknown>,
        start: number
    ): Promise<ToolCallResult> {
        const argsSummary = this.summarizeArgs(args)
        const policy = this.config.toolPolicy
        if (policy?.allowGlob === false) {
            return this.deniedTrace('glob', argsSummary, 'glob tool disabled', start)
        }
        const patternRaw = typeof args.pattern === 'string' ? args.pattern.trim() : ''
        if (!patternRaw) {
            const content = 'glob 需要非空 pattern 参数'
            const trace = this.record(
                'glob',
                argsSummary,
                0,
                Buffer.byteLength(content, 'utf8'),
                'error',
                this.now() - start,
                'invalid_pattern'
            )
            return {content, trace}
        }
        const basePathRaw = args.path === undefined ? '' : normalizeToolPath(args.path)
        if (basePathRaw === null) {
            return this.deniedTrace('glob', argsSummary, 'path escapes repository root', start)
        }
        if (basePathRaw && this.isDenied(basePathRaw)) {
            return this.deniedTrace('glob', argsSummary, `path denied: ${basePathRaw}`, start)
        }
        const fullPattern = basePathRaw
            ? `${basePathRaw.replace(/\/+$/, '')}/${patternRaw.replace(/^\/+/, '')}`
            : patternRaw
        const maxResults = this.config.toolBudget?.maxGlobResults ?? 50
        let files: string[]
        try {
            files = await this.provider.listFiles({glob: fullPattern})
        } catch (error) {
            const content = `glob 失败: ${
                error instanceof Error ? error.message : String(error)
            }`
            const trace = this.record(
                'glob',
                argsSummary,
                0,
                Buffer.byteLength(content, 'utf8'),
                'error',
                this.now() - start,
                'glob_error'
            )
            return {content, trace}
        }
        const filtered = files
            .map(file => normalizeRepoPath(file))
            .filter(file => !this.isDenied(file))
            .filter(file => !this.ignoreMatcher.isIgnored(file))
        const limited = filtered.slice(0, maxResults)
        const truncated = filtered.length > limited.length
        const content =
            limited.length > 0 ? limited.join('\n') : '未匹配到文件'
        const trace = this.record(
            'glob',
            {...argsSummary, pattern: fullPattern},
            limited.length,
            Buffer.byteLength(content, 'utf8'),
            truncated ? 'truncated' : 'ok',
            this.now() - start,
            truncated ? 'maxGlobResults exceeded' : undefined
        )
        return {content, trace}
    }

    private async grepTool(
        args: Record<string, unknown>,
        start: number
    ): Promise<ToolCallResult> {
        const argsSummary = this.summarizeArgs(args)
        const policy = this.config.toolPolicy
        if (policy?.allowGrep === false) {
            return this.deniedTrace('grep', argsSummary, 'grep tool disabled', start)
        }
        const patternRaw = typeof args.pattern === 'string' ? args.pattern : ''
        if (!patternRaw) {
            const content = 'grep 需要非空 pattern 参数'
            const trace = this.record(
                'grep',
                argsSummary,
                0,
                Buffer.byteLength(content, 'utf8'),
                'error',
                this.now() - start,
                'invalid_pattern'
            )
            return {content, trace}
        }
        let regex: RegExp
        try {
            regex = new RegExp(patternRaw, 'i')
        } catch (error) {
            const content = `非法正则表达式: ${
                error instanceof Error ? error.message : String(error)
            }`
            const trace = this.record(
                'grep',
                argsSummary,
                0,
                Buffer.byteLength(content, 'utf8'),
                'error',
                this.now() - start,
                'invalid_regex'
            )
            return {content, trace}
        }
        const pathGlobs = Array.isArray(args.pathGlobs)
            ? (args.pathGlobs as unknown[]).filter(
                  (item): item is string => typeof item === 'string'
              )
            : []
        const contextLines =
            typeof args.contextLines === 'number' && Number.isFinite(args.contextLines)
                ? Math.max(0, Math.min(3, Math.trunc(args.contextLines)))
                : 0
        const maxResults = this.config.toolBudget?.maxGrepResults ?? 50
        const remainingRead = Math.max(
            0,
            (this.config.toolBudget?.maxReadBytes ?? 524288) - this.readBytes
        )
        const allFiles = (
            await this.provider.listFiles({maxResults: 3000})
        )
            .map(file => normalizeRepoPath(file))
            .filter(file => !this.isDenied(file))
            .filter(file => !isBinaryPath(file))
            .filter(file => !this.ignoreMatcher.isIgnored(file))
            .filter(file =>
                pathGlobs.length === 0
                    ? true
                    : pathGlobs.some(glob => matchGlobPattern(file, glob))
            )
        const output: string[] = []
        let matchCount = 0
        let read = 0
        let truncated = false
        let budgetHit = false
        for (const file of allFiles) {
            if (matchCount >= maxResults) {
                truncated = true
                break
            }
            if (read >= remainingRead) {
                budgetHit = true
                this.budgetExhausted = true
                break
            }
            const content = await this.provider.readFile(file)
            if (content === null || looksBinaryContent(content)) {
                continue
            }
            const bytes = Buffer.byteLength(content, 'utf8')
            if (read + bytes > remainingRead) {
                const allowed = Math.max(0, remainingRead - read)
                read += allowed
                budgetHit = true
                this.budgetExhausted = true
                output.push(`[读取预算耗尽，文件 ${file} 未完整搜索]`)
                break
            }
            read += bytes
            const lines = content.split('\n')
            for (let i = 0; i < lines.length; i++) {
                if (matchCount >= maxResults) {
                    truncated = true
                    break
                }
                if (regex.test(lines[i])) {
                    matchCount++
                    if (contextLines > 0) {
                        const from = Math.max(0, i - contextLines)
                        const to = Math.min(lines.length - 1, i + contextLines)
                        for (let j = from; j <= to; j++) {
                            output.push(`${file}:${j + 1}:${lines[j]}`)
                        }
                    } else {
                        output.push(`${file}:${i + 1}:${lines[i]}`)
                    }
                }
                regex.lastIndex = 0
            }
        }
        this.readBytes += read
        const content =
            output.length > 0 ? output.join('\n') : '未匹配到内容'
        let status: ToolTraceEntry['status'] = 'ok'
        if (budgetHit) {
            status = 'budget_exhausted'
        } else if (truncated) {
            status = 'truncated'
        }
        const trace = this.record(
            'grep',
            argsSummary,
            matchCount,
            Buffer.byteLength(content, 'utf8'),
            status,
            this.now() - start,
            budgetHit
                ? 'maxReadBytes exceeded'
                : truncated
                  ? 'maxGrepResults exceeded'
                  : undefined
        )
        return {content, trace}
    }

    private async listTool(
        args: Record<string, unknown>,
        start: number
    ): Promise<ToolCallResult> {
        const argsSummary = this.summarizeArgs(args)
        const policy = this.config.toolPolicy
        if (policy?.allowList === false) {
            return this.deniedTrace('list', argsSummary, 'list tool disabled', start)
        }
        const basePath = args.path === undefined ? '' : normalizeToolPath(args.path)
        if (basePath === null) {
            return this.deniedTrace('list', argsSummary, 'path escapes repository root', start)
        }
        if (basePath && this.isDenied(basePath)) {
            return this.deniedTrace('list', argsSummary, `path denied: ${basePath}`, start)
        }
        const prefix = basePath ? `${basePath.replace(/\/+$/, '')}/` : ''
        const files = await this.provider.listFiles({maxResults: 3000})
        const entries = new Set<string>()
        for (const rawFile of files) {
            const file = normalizeRepoPath(rawFile)
            if (prefix && !file.startsWith(prefix)) {
                continue
            }
            const rest = prefix ? file.slice(prefix.length) : file
            if (!rest) {
                continue
            }
            const first = rest.split('/')[0]
            const entry = rest.includes('/') ? `${first}/` : first
            const fullEntry = `${prefix}${entry}`
            if (this.isDenied(fullEntry.replace(/\/$/, ''))) {
                continue
            }
            entries.add(entry)
        }
        const sorted = Array.from(entries).sort()
        const limited = sorted.slice(0, 200)
        const truncated = sorted.length > limited.length
        const content =
            limited.length > 0 ? limited.join('\n') : '目录为空'
        const trace = this.record(
            'list',
            argsSummary,
            limited.length,
            Buffer.byteLength(content, 'utf8'),
            truncated ? 'truncated' : 'ok',
            this.now() - start,
            truncated ? 'maxListResults exceeded' : undefined
        )
        return {content, trace}
    }

    private loadRulesTool(
        args: Record<string, unknown>,
        start: number
    ): ToolCallResult {
        const argsSummary = this.summarizeArgs(args)
        if (!this.config.ruleDisclosure?.enableLoadRulesTool) {
            return this.deniedTrace('load_rules', argsSummary, 'load_rules tool disabled', start)
        }
        if (!this.rulePack) {
            const content = '当前没有可加载的规则包'
            const trace = this.record(
                'load_rules',
                argsSummary,
                0,
                Buffer.byteLength(content, 'utf8'),
                'error',
                this.now() - start,
                'no_rule_pack'
            )
            return {content, trace}
        }
        const requested = Array.isArray(args.ruleIds)
            ? (args.ruleIds as unknown[]).filter(
                  (item): item is string => typeof item === 'string'
              )
            : []
        const rules = this.rulePack.rules ?? []
        const byId = new Map(rules.map(rule => [rule.ruleId, rule]))
        const loaded: string[] = []
        const blocks: string[] = []
        const unknown: string[] = []
        for (const ruleId of requested) {
            const rule = byId.get(ruleId)
            if (!rule) {
                unknown.push(ruleId)
                continue
            }
            if (
                this.selectedRuleIds.has(ruleId) ||
                this.loadedOnDemandRuleIds.includes(ruleId)
            ) {
                continue
            }
            this.loadedOnDemandRuleIds.push(ruleId)
            loaded.push(ruleId)
            blocks.push(renderRuleFullMarkdown(rule))
        }
        const sections: string[] = []
        if (blocks.length > 0) {
            sections.push(blocks.join('\n\n'))
        }
        if (unknown.length > 0) {
            sections.push(`未找到或不允许加载的规则 ID: ${unknown.join(', ')}`)
        }
        if (sections.length === 0) {
            sections.push('请求的规则均已加载或无需重复加载。')
        }
        const content = sections.join('\n\n')
        const remainingRead = Math.max(
            0,
            (this.config.toolBudget?.maxReadBytes ?? 524288) - this.readBytes
        )
        let finalContent = content
        let status: ToolTraceEntry['status'] = 'ok'
        if (Buffer.byteLength(content, 'utf8') > remainingRead) {
            finalContent = `${truncateBytes(content, remainingRead)}\n...[读取字节预算耗尽]`
            this.readBytes += remainingRead
            this.budgetExhausted = true
            status = 'budget_exhausted'
        } else {
            this.readBytes += Buffer.byteLength(content, 'utf8')
        }
        const trace = this.record(
            'load_rules',
            {...argsSummary, ruleIds: requested},
            loaded.length,
            Buffer.byteLength(finalContent, 'utf8'),
            status,
            this.now() - start,
            status === 'budget_exhausted' ? 'maxReadBytes exceeded' : undefined
        )
        return {content: finalContent, trace}
    }
}

export interface ToolDefinitionOptions {
    enableLoadRulesTool?: boolean
    allowRead?: boolean
    allowGlob?: boolean
    allowGrep?: boolean
    allowList?: boolean
}

export function getRepoToolDefinitions(
    options: ToolDefinitionOptions = {}
): Array<Record<string, unknown>> {
    const tools: Array<Record<string, unknown>> = []
    if (options.allowRead !== false) {
        tools.push({
            type: 'function',
            function: {
                name: 'read',
                description:
                    '只读读取仓库内指定文件或行范围内容；路径必须在仓库根内且禁止敏感文件。',
                parameters: {
                    type: 'object',
                    properties: {
                        path: {type: 'string', description: '仓库相对路径'},
                        startLine: {type: 'integer', minimum: 1},
                        endLine: {type: 'integer', minimum: 1}
                    },
                    required: ['path']
                }
            }
        })
    }
    if (options.allowGlob !== false) {
        tools.push({
            type: 'function',
            function: {
                name: 'glob',
                description:
                    '只读列出匹配 glob 模式的仓库文件路径；受结果数量预算限制。',
                parameters: {
                    type: 'object',
                    properties: {
                        pattern: {type: 'string', description: 'glob 模式'},
                        path: {type: 'string', description: '可选起始目录'}
                    },
                    required: ['pattern']
                }
            }
        })
    }
    if (options.allowGrep !== false) {
        tools.push({
            type: 'function',
            function: {
                name: 'grep',
                description:
                    '只读在仓库文本文件中按正则搜索匹配行；受命中数量与读取预算限制。',
                parameters: {
                    type: 'object',
                    properties: {
                        pattern: {type: 'string', description: '正则表达式'},
                        pathGlobs: {
                            type: 'array',
                            items: {type: 'string'},
                            description: '可选路径 glob 列表'
                        },
                        contextLines: {
                            type: 'integer',
                            minimum: 0,
                            maximum: 3
                        }
                    },
                    required: ['pattern']
                }
            }
        })
    }
    if (options.allowList) {
        tools.push({
            type: 'function',
            function: {
                name: 'list',
                description: '只读列出指定目录的直接子项。',
                parameters: {
                    type: 'object',
                    properties: {
                        path: {type: 'string', description: '可选目录路径'}
                    }
                }
            }
        })
    }
    if (options.enableLoadRulesTool) {
        tools.push({
            type: 'function',
            function: {
                name: 'load_rules',
                description:
                    '按规则 ID 加载当前规则包中未完整披露的规则正文；受工具调用预算限制。',
                parameters: {
                    type: 'object',
                    properties: {
                        ruleIds: {
                            type: 'array',
                            items: {type: 'string'},
                            description: '规则 ID 列表'
                        }
                    },
                    required: ['ruleIds']
                }
            }
        })
    }
    return tools
}
