import * as crypto from 'crypto'
import * as yaml from 'yaml'
import {IParams} from './params'
import type {
    ConfigRef,
    PathInstruction,
    PromptOverride,
    PromptStrategy,
    ReviewConfig
} from './types'
import {configError} from './util/errors'

export const DEFAULT_CONFIG_PATH = '.aliyun/code/code_review.yaml'
export const DEFAULT_DENY_PATHS = [
    '.git/**',
    '.env',
    '.env.*',
    '**/*.pem',
    '**/*.key',
    '**/*.p12',
    '**/*.pfx',
    '**/id_rsa*',
    '**/id_dsa*',
    '**/id_ecdsa*',
    '**/id_ed25519*',
    '**/.npmrc',
    '**/.pypirc'
]
export const DEFAULT_TOOL_POLICY = {
    allowRead: true,
    allowGlob: true,
    allowGrep: true,
    allowList: false,
    denyPaths: DEFAULT_DENY_PATHS,
    maxFileBytes: 262144
}

export interface RepoReviewsConfig {
    ignores: string[]
    packInstructions: Record<string, PromptOverride>
    pathInstructions: PathInstruction[]
}

export interface ParsedRepoConfig {
    reviews: RepoReviewsConfig
    warnings: string[]
}

export interface ParseRepoConfigOptions {
    enabledPacks?: string[]
    path?: string
}

export interface ResolvedReviewConfig {
    config: ReviewConfig
    warnings: string[]
    configRef?: ConfigRef
    repoConfig?: RepoReviewsConfig
}

export interface ResolveReviewConfigOptions {
    repoConfigText?: string | null
    repoConfigPath?: string
    availablePackIds?: string[]
    warn?: (message: string) => void
}

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0
}

function parseStrategy(
    value: unknown,
    prefix: string
): PromptStrategy {
    if (value === 'prepend' || value === 'append' || value === 'replace') {
        return value
    }
    throw configError(
        `${prefix}.strategy 必须是 prepend、append 或 replace，当前: ${String(
            value
        )}`
    )
}

function parseOverrideValue(
    value: unknown,
    packId: string,
    prefix: string,
    source: 'pack_instructions' | 'path_instructions',
    pathValue?: string
): PromptOverride {
    if (typeof value === 'string') {
        if (value.trim().length === 0) {
            throw configError(`${prefix}.${packId} 的内容不能为空`)
        }
        const override: PromptOverride = {
            packId,
            strategy: 'append',
            content: value,
            source
        }
        if (pathValue !== undefined) {
            override.path = pathValue
        }
        return override
    }
    if (!isObject(value)) {
        throw configError(
            `${prefix}.${packId} 必须是字符串或 {strategy, content} 对象`
        )
    }
    const allowedKeys = ['strategy', 'content']
    for (const key of Object.keys(value)) {
        if (!allowedKeys.includes(key)) {
            throw configError(`${prefix}.${packId} 存在未知字段: ${key}`)
        }
    }
    const strategy = parseStrategy(value.strategy, `${prefix}.${packId}`)
    if (!isNonEmptyString(value.content)) {
        throw configError(`${prefix}.${packId}.content 必须是非空字符串`)
    }
    const override: PromptOverride = {
        packId,
        strategy,
        content: value.content,
        source
    }
    if (pathValue !== undefined) {
        override.path = pathValue
    }
    return override
}

function parsePackInstructionMap(
    raw: unknown,
    options: {
        enabledPacks?: Set<string>
        prefix: string
        source: 'pack_instructions' | 'path_instructions'
        pathValue?: string
        warnings: string[]
    }
): Record<string, PromptOverride> {
    if (!isObject(raw)) {
        throw configError(`${options.prefix} 必须是对象`)
    }
    const result: Record<string, PromptOverride> = {}
    for (const [packId, value] of Object.entries(raw)) {
        if (!/^[a-z][a-z0-9-]*$/.test(packId)) {
            throw configError(
                `${options.prefix} 存在非法规则包 ID: ${packId}`
            )
        }
        if (options.enabledPacks && !options.enabledPacks.has(packId)) {
            options.warnings.push(
                `${options.prefix}.${packId} 指定了未启用规则包，已忽略`
            )
            continue
        }
        result[packId] = parseOverrideValue(
            value,
            packId,
            options.prefix,
            options.source,
            options.pathValue
        )
    }
    return result
}

export function parseRepoConfigYaml(
    yamlText: string,
    options: ParseRepoConfigOptions = {}
): ParsedRepoConfig {
    const warnings: string[] = []
    let raw: unknown
    try {
        raw = yaml.parse(yamlText)
    } catch (error) {
        throw configError(
            `仓库规则配置 YAML 解析失败${
                options.path ? ` (${options.path})` : ''
            }: ${error instanceof Error ? error.message : String(error)}`
        )
    }
    if (!isObject(raw)) {
        throw configError('仓库规则配置根节点必须是对象且仅包含 reviews 根结构')
    }
    const rootKeys = Object.keys(raw)
    if (!('reviews' in raw)) {
        throw configError(
            '仓库规则配置缺少 reviews 根结构，仅支持云效 reviews 格式'
        )
    }
    for (const key of rootKeys) {
        if (key !== 'reviews') {
            warnings.push(`仓库规则配置忽略未知根字段: ${key}`)
        }
    }
    if (!isObject(raw.reviews)) {
        throw configError('仓库规则配置 reviews 必须是对象')
    }
    const reviewsRaw = raw.reviews
    const allowedReviewKeys = [
        'ignores',
        'pack_instructions',
        'path_instructions'
    ]
    for (const key of Object.keys(reviewsRaw)) {
        if (!allowedReviewKeys.includes(key)) {
            warnings.push(`reviews 存在未知字段（已忽略）: ${key}`)
        }
    }

    const ignores: string[] = []
    if (reviewsRaw.ignores !== undefined) {
        if (!Array.isArray(reviewsRaw.ignores)) {
            throw configError('reviews.ignores 必须是字符串数组')
        }
        for (const [index, item] of reviewsRaw.ignores.entries()) {
            if (typeof item !== 'string') {
                throw configError(`reviews.ignores[${index}] 必须是字符串`)
            }
            const trimmed = item.trim()
            if (trimmed.length > 0) {
                ignores.push(trimmed)
            }
        }
    }

    const enabledPacks = options.enabledPacks
        ? new Set(options.enabledPacks)
        : undefined

    let packInstructions: Record<string, PromptOverride> = {}
    if (reviewsRaw.pack_instructions !== undefined) {
        packInstructions = parsePackInstructionMap(
            reviewsRaw.pack_instructions,
            {
                enabledPacks,
                prefix: 'reviews.pack_instructions',
                source: 'pack_instructions',
                warnings
            }
        )
    }

    const pathInstructions: PathInstruction[] = []
    if (reviewsRaw.path_instructions !== undefined) {
        if (!Array.isArray(reviewsRaw.path_instructions)) {
            throw configError('reviews.path_instructions 必须是数组')
        }
        reviewsRaw.path_instructions.forEach((item, index) => {
            const prefix = `reviews.path_instructions[${index}]`
            if (!isObject(item)) {
                throw configError(`${prefix} 必须是对象`)
            }
            for (const key of Object.keys(item)) {
                if (key !== 'path' && key !== 'instructions') {
                    warnings.push(`${prefix} 存在未知字段（已忽略）: ${key}`)
                }
            }
            if (!isNonEmptyString(item.path)) {
                throw configError(`${prefix}.path 必须是非空 glob 字符串`)
            }
            if (!isObject(item.instructions)) {
                throw configError(`${prefix}.instructions 必须是对象`)
            }
            const instructions = parsePackInstructionMap(
                item.instructions,
                {
                    enabledPacks,
                    prefix: `${prefix}.instructions`,
                    source: 'path_instructions',
                    pathValue: item.path,
                    warnings
                }
            )
            if (Object.keys(instructions).length > 0) {
                pathInstructions.push({
                    path: item.path,
                    instructions
                })
            }
        })
    }

    return {
        reviews: {ignores, packInstructions, pathInstructions},
        warnings
    }
}

export function sha256Hex(content: string | Buffer): string {
    return crypto.createHash('sha256').update(content).digest('hex')
}

function clampNumber(
    value: number,
    min: number,
    max: number,
    name: string,
    warnings: string[],
    integer = true
): number {
    let result = integer ? Math.trunc(value) : value
    if (!Number.isFinite(result)) {
        result = min
    }
    if (result < min) {
        warnings.push(`${name} 低于允许范围 ${min}，已夹取为 ${min}`)
        result = min
    }
    if (result > max) {
        warnings.push(`${name} 高于允许范围 ${max}，已夹取为 ${max}`)
        result = max
    }
    return result
}

export function createDefaultReviewConfig(): ReviewConfig {
    return {
        configPath: DEFAULT_CONFIG_PATH,
        enabledPacks: ['payment'],
        ignorePaths: [],
        packInstructions: {},
        pathInstructions: [],
        knowledgePaths: [],
        knowledgeDiscovery: true,
        includeDirectoryKnowledge: true,
        maxKnowledgeDocBytes: 65536,
        maxKnowledgeTotalBytes: 131072,
        ruleDisclosure: {
            maxInlineRules: 12,
            enableLoadRulesTool: true
        },
        knowledgeDisclosure: {
            excerptMode: 'headings_plus_relevant'
        },
        includePreexisting: false,
        notifyOnSkip: false,
        postSummaryWhenNoFindings: true,
        dedupeComments: true,
        concurrency: 5,
        maxDiffBytesPerFile: 200000,
        llmTimeoutMs: 600000,
        contextMode: 'auto',
        toolBudget: {
            maxCalls: 8,
            maxReadBytes: 524288,
            maxGlobResults: 50,
            maxGrepResults: 50
        },
        toolPolicy: {...DEFAULT_TOOL_POLICY, denyPaths: [...DEFAULT_DENY_PATHS]},
        infraFailureMode: 'mark_unavailable',
        llmChatPrompt: '',
        modelName: 'deepseek-v3',
        aiBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        temperature: 0.2
    }
}

export function resolveReviewConfig(
    params: IParams,
    options: ResolveReviewConfigOptions = {}
): ResolvedReviewConfig {
    const warnings: string[] = []
    const warn = (message: string): void => {
        warnings.push(message)
        if (options.warn) {
            options.warn(message)
        }
    }
    const config = createDefaultReviewConfig()

    const enabledPacks = Array.from(
        new Set(
            (params.rulePacks ?? ['payment'])
                .map(item => item.trim())
                .filter(item => item.length > 0)
        )
    )
    if (enabledPacks.length === 0) {
        enabledPacks.push('payment')
    }
    if (options.availablePackIds) {
        const available = new Set(options.availablePackIds)
        for (const packId of enabledPacks) {
            if (!available.has(packId)) {
                throw configError(
                    `未知规则包 ID: ${packId}；可用规则包: ${Array.from(
                        available
                    ).join(', ')}`
                )
            }
        }
    }
    config.enabledPacks = enabledPacks

    const configPath = (params.configPath ?? '').trim() || DEFAULT_CONFIG_PATH
    config.configPath = configPath

    let repoConfig: RepoReviewsConfig | undefined
    let configRef: ConfigRef | undefined
    if (
        typeof options.repoConfigText === 'string' &&
        options.repoConfigText.trim().length > 0
    ) {
        const parsed = parseRepoConfigYaml(options.repoConfigText, {
            enabledPacks,
            path: options.repoConfigPath ?? configPath
        })
        for (const warning of parsed.warnings) {
            warn(warning)
        }
        repoConfig = parsed.reviews
        configRef = {
            path: options.repoConfigPath ?? configPath,
            sha256: sha256Hex(options.repoConfigText)
        }
    } else if (
        options.repoConfigText !== undefined &&
        options.repoConfigText !== null &&
        options.repoConfigText.trim().length === 0
    ) {
        // Empty file is treated as invalid YAML structure if it exists.
        parseRepoConfigYaml(options.repoConfigText, {
            enabledPacks,
            path: options.repoConfigPath ?? configPath
        })
    }

    const repoIgnores = repoConfig?.ignores ?? []
    const stepIgnores = (params.ignorePaths ?? [])
        .map(item => item.trim())
        .filter(item => item.length > 0)
    config.ignorePaths = [...repoIgnores, ...stepIgnores]
    config.packInstructions = repoConfig?.packInstructions ?? {}
    config.pathInstructions = repoConfig?.pathInstructions ?? []

    config.knowledgePaths = (params.knowledgePaths ?? [])
        .map(item => item.trim())
        .filter(item => item.length > 0)
    config.knowledgeDiscovery = params.knowledgeDiscovery ?? true
    config.includeDirectoryKnowledge =
        params.includeDirectoryKnowledge ?? true
    config.maxKnowledgeDocBytes = clampNumber(
        params.maxKnowledgeDocBytes ?? 65536,
        1,
        Number.MAX_SAFE_INTEGER,
        'maxKnowledgeDocBytes',
        warnings
    )
    config.maxKnowledgeTotalBytes = clampNumber(
        params.maxKnowledgeTotalBytes ?? 131072,
        1,
        Number.MAX_SAFE_INTEGER,
        'maxKnowledgeTotalBytes',
        warnings
    )
    config.ruleDisclosure = {
        maxInlineRules: clampNumber(
            params.maxInlineRules ?? 12,
            1,
            1000,
            'maxInlineRules',
            warnings
        ),
        enableLoadRulesTool: params.enableLoadRulesTool ?? true
    }
    config.includePreexisting = params.includePreexisting ?? false
    config.notifyOnSkip = params.notifyOnSkip ?? false
    config.postSummaryWhenNoFindings =
        params.postSummaryWhenNoFindings ?? true
    config.dedupeComments = params.dedupeComments ?? true
    config.concurrency = clampNumber(
        params.concurrency ?? 5,
        1,
        10,
        'concurrency',
        warnings
    )
    config.maxDiffBytesPerFile = clampNumber(
        params.maxDiffBytesPerFile ?? 200000,
        1,
        Number.MAX_SAFE_INTEGER,
        'maxDiffBytesPerFile',
        warnings
    )
    config.llmTimeoutMs = clampNumber(
        params.llmTimeoutMs ?? 600000,
        1,
        Number.MAX_SAFE_INTEGER,
        'llmTimeoutMs',
        warnings
    )
    config.contextMode =
        params.contextMode === 'single_shot' ? 'single_shot' : 'auto'
    config.toolBudget = {
        maxCalls: clampNumber(
            params.toolMaxCalls ?? 8,
            0,
            1000,
            'toolMaxCalls',
            warnings
        ),
        maxReadBytes: clampNumber(
            params.toolMaxReadBytes ?? 524288,
            0,
            Number.MAX_SAFE_INTEGER,
            'toolMaxReadBytes',
            warnings
        ),
        maxGlobResults: clampNumber(
            params.toolMaxGlobResults ?? 50,
            0,
            10000,
            'toolMaxGlobResults',
            warnings
        ),
        maxGrepResults: clampNumber(
            params.toolMaxGrepResults ?? 50,
            0,
            10000,
            'toolMaxGrepResults',
            warnings
        )
    }
    config.toolPolicy = {
        ...DEFAULT_TOOL_POLICY,
        denyPaths: [...DEFAULT_DENY_PATHS]
    }
    config.infraFailureMode =
        params.infraFailureMode === 'fail_step'
            ? 'fail_step'
            : 'mark_unavailable'
    config.llmChatPrompt = params.llmChatPrompt ?? ''
    config.modelName = (params.modelName ?? '').trim() || 'deepseek-v3'
    config.aiBaseUrl =
        (params.aiBaseUrl ?? '').trim() ||
        'https://dashscope.aliyuncs.com/compatible-mode/v1'
    const temperature = Number.isFinite(params.temperature)
        ? params.temperature
        : 0.2
    config.temperature = clampNumber(
        temperature,
        0,
        2,
        'temperature',
        warnings,
        false
    )
    config.yunxiaoToken = params.yunxiaoToken
    config.orgId = params.orgId
    config.dashscopeApikey = params.dashscopeApikey

    return {config, warnings, configRef, repoConfig}
}

export const loadReviewConfig = resolveReviewConfig

export function describeConfigSnapshot(config: ReviewConfig): Record<string, unknown> {
    return {
        configPath: config.configPath,
        enabledPacks: [...config.enabledPacks],
        ignoreCount: config.ignorePaths.length,
        knowledgePaths: [...config.knowledgePaths],
        knowledgeDiscovery: config.knowledgeDiscovery,
        includeDirectoryKnowledge: config.includeDirectoryKnowledge,
        maxKnowledgeDocBytes: config.maxKnowledgeDocBytes,
        maxKnowledgeTotalBytes: config.maxKnowledgeTotalBytes,
        ruleDisclosure: {...config.ruleDisclosure},
        includePreexisting: config.includePreexisting,
        notifyOnSkip: config.notifyOnSkip,
        postSummaryWhenNoFindings: config.postSummaryWhenNoFindings,
        dedupeComments: config.dedupeComments,
        concurrency: config.concurrency,
        maxDiffBytesPerFile: config.maxDiffBytesPerFile,
        llmTimeoutMs: config.llmTimeoutMs,
        contextMode: config.contextMode,
        toolBudget: {...config.toolBudget},
        infraFailureMode: config.infraFailureMode,
        modelName: config.modelName,
        aiBaseUrl: config.aiBaseUrl,
        temperature: config.temperature,
        yunxiaoTokenConfigured:
            typeof config.yunxiaoToken === 'string' &&
            config.yunxiaoToken.length > 0,
        dashscopeApikeyConfigured:
            typeof config.dashscopeApikey === 'string' &&
            config.dashscopeApikey.length > 0
    }
}
