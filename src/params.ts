import process from 'process'
import CodeSource from './code_source'
import type {ContextMode, InfraFailureMode} from './types'

export const SECRET_PARAM_FIELDS = ['yunxiaoToken', 'dashscopeApikey'] as const
export type SecretParamField = (typeof SECRET_PARAM_FIELDS)[number]

export const SECRET_ENV_FALLBACKS: Record<SecretParamField, readonly string[]> = {
    yunxiaoToken: ['YUNXIAO_TOKEN'],
    dashscopeApikey: ['BAILIAN_APIKEY']
}

export const DEFAULT_MODEL_NAME = 'deepseek-v3'
export const DEFAULT_AI_BASE_URL =
    'https://dashscope.aliyuncs.com/compatible-mode/v1'
export const DEFAULT_CONFIG_PATH = '.aliyun/code/code_review.yaml'

export class IParams {
    pipelineID!: number
    pipelineName!: string
    buildNumber!: number
    workSpace!: string
    projectDir!: string
    buildJobID!: number

    yunxiaoToken!: string
    orgId!: string
    source!: string
    sources!: string

    dashscopeApikey!: string
    modelName!: string
    llmChatPrompt!: string
    temperature!: number
    aiBaseUrl!: string
    llmTimeoutMs!: number

    rulePacks!: string[]
    configPath!: string
    ignorePaths!: string[]

    knowledgePaths!: string[]
    knowledgeDiscovery!: boolean
    includeDirectoryKnowledge!: boolean
    maxKnowledgeDocBytes!: number
    maxKnowledgeTotalBytes!: number
    maxInlineRules!: number
    enableLoadRulesTool!: boolean

    contextMode!: ContextMode
    toolMaxCalls!: number
    toolMaxReadBytes!: number
    toolMaxGlobResults!: number
    toolMaxGrepResults!: number

    concurrency!: number
    maxDiffBytesPerFile!: number
    includePreexisting!: boolean
    notifyOnSkip!: boolean
    postSummaryWhenNoFindings!: boolean
    dedupeComments!: boolean
    infraFailureMode!: InfraFailureMode

    getCurrentSourceWithMr(): CodeSource | null {
        if (!this.sources || !this.source) {
            return null
        }
        const sources: CodeSource[] = JSON.parse(this.sources)
        const currentSource = sources.filter(
            source => source.type === 'codeup' && source.name === this.source!
        )
        if (
            currentSource.length === 1 &&
            !!currentSource[0].data?.codeupMrLocalId
        ) {
            return currentSource[0]
        }
        return null
    }
}

function readEnv(
    env: NodeJS.ProcessEnv,
    names: string | string[]
): string | undefined {
    const keys = Array.isArray(names) ? names : [names]
    for (const key of keys) {
        const value = env[key]
        if (typeof value === 'string' && value.trim().length > 0) {
            return value
        }
    }
    return undefined
}

export function parseBoolean(
    value: string | undefined,
    defaultValue: boolean
): boolean {
    if (typeof value !== 'string') {
        return defaultValue
    }
    const normalized = value.trim().toLowerCase()
    if (normalized.length === 0) {
        return defaultValue
    }
    if (['true', '1', 'yes', 'y', 'on'].includes(normalized)) {
        return true
    }
    if (['false', '0', 'no', 'n', 'off'].includes(normalized)) {
        return false
    }
    return defaultValue
}

export function parseNumber(
    value: string | undefined,
    defaultValue: number,
    options: {integer?: boolean; min?: number; max?: number} = {}
): number {
    if (typeof value !== 'string' || value.trim().length === 0) {
        return defaultValue
    }
    const parsed = Number(value.trim())
    if (!Number.isFinite(parsed)) {
        return defaultValue
    }
    let result = options.integer ? Math.trunc(parsed) : parsed
    if (options.min !== undefined && result < options.min) {
        result = options.min
    }
    if (options.max !== undefined && result > options.max) {
        result = options.max
    }
    return result
}

export function parseList(
    value: string | undefined,
    defaultValue: string[] = [],
    options: {comma?: boolean} = {}
): string[] {
    if (typeof value !== 'string') {
        return [...defaultValue]
    }
    const trimmed = value.trim()
    if (trimmed.length === 0) {
        return [...defaultValue]
    }
    const separator = options.comma ? /\r?\n|\\n|,/ : /\r?\n|\\n/
    const items = trimmed
        .split(separator)
        .map(item => item.trim())
        .filter(item => item.length > 0)
    return items.length > 0 ? items : [...defaultValue]
}

function readList(
    env: NodeJS.ProcessEnv,
    names: string | string[],
    defaultValue: string[],
    options: {comma?: boolean} = {}
): string[] {
    const raw = readEnv(env, names)
    return parseList(raw, defaultValue, options)
}

function readOptionalString(
    env: NodeJS.ProcessEnv,
    names: string | string[]
): string {
    const raw = readEnv(env, names)
    if (raw === undefined) {
        return ''
    }
    return raw
}

function isSecretPlaceholder(
    value: string,
    field: SecretParamField
): boolean {
    const trimmed = value.trim()
    const names = new Set<string>([field, ...SECRET_ENV_FALLBACKS[field]])
    for (const name of names) {
        if (
            trimmed === `\${${name}}` ||
            trimmed === `$${name}`
        ) {
            return true
        }
    }
    return false
}

export function resolveSecretParam(
    env: NodeJS.ProcessEnv,
    field: SecretParamField
): string {
    const raw = readEnv(env, field)
    if (raw !== undefined) {
        const trimmed = raw.trim()
        if (
            trimmed.length > 0 &&
            !isSecretPlaceholder(trimmed, field)
        ) {
            return trimmed
        }
    }
    for (const fallbackName of SECRET_ENV_FALLBACKS[field]) {
        const fallback = env[fallbackName]
        if (typeof fallback !== 'string') {
            continue
        }
        const trimmed = fallback.trim()
        if (
            trimmed.length > 0 &&
            !isSecretPlaceholder(trimmed, field)
        ) {
            return trimmed
        }
    }
    return ''
}

function parseContextMode(value: string | undefined): ContextMode {
    const normalized = (value ?? '').trim().toLowerCase()
    if (normalized === 'auto' || normalized === 'single_shot') {
        return normalized
    }
    return 'auto'
}

function parseInfraFailureMode(
    value: string | undefined
): InfraFailureMode {
    const normalized = (value ?? '').trim().toLowerCase()
    if (normalized === 'fail_step' || normalized === 'mark_unavailable') {
        return normalized
    }
    return 'mark_unavailable'
}

function parseTemperature(value: string | undefined): number {
    const parsed = parseNumber(value, 0.2)
    if (parsed < 0 || parsed > 2) {
        return 0.2
    }
    return parsed
}

export function parseParams(env: NodeJS.ProcessEnv = process.env): IParams {
    const params = new IParams()

    params.pipelineID = parseNumber(env.PIPELINE_ID, 0, {integer: true})
    params.pipelineName = env.PIPELINE_NAME ?? ''
    params.buildNumber = parseNumber(env.BUILD_NUMBER, 0, {integer: true})
    params.workSpace = env.WORK_SPACE ?? ''
    params.projectDir = env.PROJECT_DIR ?? ''
    params.buildJobID = parseNumber(env.BUILD_JOB_ID, 0, {integer: true})

    params.yunxiaoToken = resolveSecretParam(env, 'yunxiaoToken')
    params.orgId = env.ORGANIZATION_ID ?? ''
    params.source = env.source ?? ''
    params.sources = env.SOURCES ?? ''

    params.dashscopeApikey = resolveSecretParam(env, 'dashscopeApikey')
    params.modelName =
        readEnv(env, 'modelName')?.trim() || DEFAULT_MODEL_NAME
    params.llmChatPrompt = readOptionalString(env, 'llmChatPrompt')
    params.temperature = parseTemperature(
        readEnv(env, 'temperature')
    )
    params.aiBaseUrl =
        readEnv(env, 'aiBaseUrl')?.trim() || DEFAULT_AI_BASE_URL
    params.llmTimeoutMs = parseNumber(
        readEnv(env, 'llmTimeoutMs'),
        600000,
        {integer: true, min: 1}
    )

    params.rulePacks = readList(env, 'rulePacks', ['payment'], {comma: true})
    params.configPath =
        readEnv(env, 'configPath')?.trim() || DEFAULT_CONFIG_PATH
    params.ignorePaths = readList(env, 'ignorePaths', [])

    params.knowledgePaths = readList(env, 'knowledgePaths', [])
    params.knowledgeDiscovery = parseBoolean(
        readEnv(env, 'knowledgeDiscovery'),
        true
    )
    params.includeDirectoryKnowledge = parseBoolean(
        readEnv(env, 'includeDirectoryKnowledge'),
        true
    )
    params.maxKnowledgeDocBytes = parseNumber(
        readEnv(env, 'maxKnowledgeDocBytes'),
        65536,
        {integer: true, min: 1}
    )
    params.maxKnowledgeTotalBytes = parseNumber(
        readEnv(env, 'maxKnowledgeTotalBytes'),
        131072,
        {integer: true, min: 1}
    )
    params.maxInlineRules = parseNumber(
        readEnv(env, 'maxInlineRules'),
        12,
        {integer: true, min: 1}
    )
    params.enableLoadRulesTool = parseBoolean(
        readEnv(env, 'enableLoadRulesTool'),
        true
    )

    params.contextMode = parseContextMode(readEnv(env, 'contextMode'))
    params.toolMaxCalls = parseNumber(
        readEnv(env, 'toolMaxCalls'),
        8,
        {integer: true, min: 0}
    )
    params.toolMaxReadBytes = parseNumber(
        readEnv(env, 'toolMaxReadBytes'),
        524288,
        {integer: true, min: 0}
    )
    params.toolMaxGlobResults = parseNumber(
        readEnv(env, 'toolMaxGlobResults'),
        50,
        {integer: true, min: 0}
    )
    params.toolMaxGrepResults = parseNumber(
        readEnv(env, 'toolMaxGrepResults'),
        50,
        {integer: true, min: 0}
    )

    params.concurrency = parseNumber(
        readEnv(env, 'concurrency'),
        5,
        {integer: true, min: 1, max: 10}
    )
    params.maxDiffBytesPerFile = parseNumber(
        readEnv(env, 'maxDiffBytesPerFile'),
        200000,
        {integer: true, min: 1}
    )
    params.includePreexisting = parseBoolean(
        readEnv(env, 'includePreexisting'),
        false
    )
    params.notifyOnSkip = parseBoolean(readEnv(env, 'notifyOnSkip'), false)
    params.postSummaryWhenNoFindings = parseBoolean(
        readEnv(env, 'postSummaryWhenNoFindings'),
        true
    )
    params.dedupeComments = parseBoolean(
        readEnv(env, 'dedupeComments'),
        true
    )
    params.infraFailureMode = parseInfraFailureMode(
        readEnv(env, 'infraFailureMode')
    )

    return params
}

export function getParams(): IParams {
    return parseParams(process.env)
}

export function maskSecret(value: string | undefined | null): string {
    if (typeof value !== 'string') {
        return ''
    }
    return value.trim().length > 0 ? '***configured***' : ''
}

export function redactParams(params: IParams): Record<string, unknown> {
    const source = params as unknown as Record<string, unknown>
    const result: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(source)) {
        if (typeof value === 'function') {
            continue
        }
        if ((SECRET_PARAM_FIELDS as readonly string[]).includes(key)) {
            result[key] = maskSecret(
                typeof value === 'string' ? value : undefined
            )
            continue
        }
        result[key] = Array.isArray(value) ? [...value] : value
    }
    return result
}

export const getSafeParams = redactParams
