import OpenAI from 'openai'
import {Hunk} from './code_review_patch'
import {getLanguageFromExtension, getPromptForLanguage} from './prompts'
import type {
    ContextMode,
    ContextModeUsed,
    Confidence,
    FindingSpecRef,
    Severity
} from './types'
import {
    classifyError,
    isStepError,
    modelUnavailableError,
    nonJsonError,
    StepError
} from './util/errors'
import {safeWarn} from './util/logger'

export class ReviewResult {
    fileName: string
    lineNumber: number
    comment: string

    constructor(fileName: string, lineNumber: number, comment: string) {
        this.fileName = fileName
        this.lineNumber = lineNumber
        this.comment = comment
    }
}

export interface LlmFindingDraft {
    ruleId: string
    riskLevel: Severity | string
    line: number
    summary: string
    evidence?: string
    reason: string
    suggestion: string
    specRef?: Partial<FindingSpecRef>
    confidence?: Confidence | string
    uncertainty?: string
}

export interface LlmReviewRequest {
    systemPrompt: string
    userPrompt: string
    filePath: string
    tools?: Array<Record<string, unknown>>
    toolExecutor?: (
        name: string,
        args: Record<string, unknown>
    ) => Promise<string>
    contextMode?: ContextMode
    selectedRuleIds?: string[]
    catalogRuleIds?: string[]
}

export type LlmReviewStatus =
    | 'findings'
    | 'no_findings'
    | 'parse_error'
    | 'unavailable'

export interface LlmReviewResult {
    status: LlmReviewStatus
    findings: LlmFindingDraft[]
    error?: StepError
    contextModeUsed: ContextModeUsed
    toolCalls: number
    budgetExhausted: boolean
    rawContent?: string
}

export interface OpenAiCompatibleClient {
    chat: {
        completions: {
            create: (params: Record<string, unknown>) => Promise<any>
        }
    }
}

export interface LlmChatOptions {
    apiKey: string
    modelName: string
    baseUrl?: string
    temperature?: number
    timeoutMs?: number
    maxRetries?: number
    retryBaseDelayMs?: number
    sleep?: (ms: number) => Promise<void>
    openaiClient?: OpenAiCompatibleClient
}

interface ChatMessage {
    role: 'system' | 'user' | 'assistant' | 'tool'
    content: string | null
    tool_calls?: any[]
    tool_call_id?: string
    name?: string
}

function defaultSleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms))
}

function isToolsUnsupportedError(error: unknown): boolean {
    const shape = error as {
        status?: number
        statusCode?: number
        code?: string
        type?: string
        message?: string
        error?: {message?: string; code?: string; type?: string}
        response?: {status?: number; data?: unknown}
    }
    const status =
        shape?.status ?? shape?.statusCode ?? shape?.response?.status
    if (status !== undefined && ![400, 404, 422].includes(status)) {
        return false
    }
    const text = [
        shape?.message,
        shape?.code,
        shape?.type,
        shape?.error?.message,
        shape?.error?.code,
        shape?.error?.type
    ]
        .filter(item => typeof item === 'string')
        .join(' ')
        .toLowerCase()
    const mentionsTools = /(tools?|tool_calls|function[ _-]?calling|functions?)/.test(
        text
    )
    if (!mentionsTools) {
        return false
    }
    return /(not support|unsupported|not allowed|unknown|invalid|does not support|cannot|not available)/.test(
        text
    )
}

function stripCodeFence(content: string): string {
    const trimmed = content.trim()
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i)
    if (fenced) {
        return fenced[1].trim()
    }
    return trimmed
}

export function parseReviewFindingsContent(content: string): LlmFindingDraft[] {
    const trimmed = content.trim()
    if (trimmed.length === 0) {
        throw nonJsonError('模型返回空内容，无法解析为 review-finding/v1')
    }
    const jsonText = stripCodeFence(trimmed)
    let parsed: unknown
    try {
        parsed = JSON.parse(jsonText)
    } catch (error) {
        throw nonJsonError(
            `模型输出不是合法 JSON: ${
                error instanceof Error ? error.message : String(error)
            }`
        )
    }
    if (Array.isArray(parsed)) {
        return parsed as LlmFindingDraft[]
    }
    if (
        parsed &&
        typeof parsed === 'object' &&
        Array.isArray((parsed as {findings?: unknown}).findings)
    ) {
        return (parsed as {findings: LlmFindingDraft[]}).findings
    }
    throw nonJsonError('模型输出 JSON 不符合 review-finding/v1 契约（缺少 findings 数组）')
}

export class LlmChat {
    readonly modelName: string
    readonly temperature: number
    readonly timeoutMs: number
    private readonly client?: OpenAiCompatibleClient
    private readonly maxRetries: number
    private readonly retryBaseDelayMs: number
    private readonly sleep: (ms: number) => Promise<void>
    private readonly apiKeyConfigured: boolean

    constructor(options: LlmChatOptions) {
        this.modelName = options.modelName || 'deepseek-v3'
        this.temperature =
            typeof options.temperature === 'number' &&
            Number.isFinite(options.temperature) &&
            options.temperature >= 0 &&
            options.temperature <= 2
                ? options.temperature
                : 0.2
        this.timeoutMs = options.timeoutMs ?? 600000
        this.maxRetries = options.maxRetries ?? 3
        this.retryBaseDelayMs = options.retryBaseDelayMs ?? 300
        this.sleep = options.sleep ?? defaultSleep
        const apiKey = (options.apiKey ?? '').trim()
        this.apiKeyConfigured = apiKey.length > 0
        if (options.openaiClient) {
            this.client = options.openaiClient
        } else if (this.apiKeyConfigured) {
            this.client = new OpenAI({
                apiKey,
                baseURL:
                    options.baseUrl ||
                    'https://dashscope.aliyuncs.com/compatible-mode/v1',
                timeout: this.timeoutMs,
                maxRetries: 0
            }) as unknown as OpenAiCompatibleClient
        }
    }

    private async callWithRetry(
        params: Record<string, unknown>,
        context: string
    ): Promise<any> {
        if (!this.client) {
            throw modelUnavailableError('模型 API Key 未配置，无法调用模型服务')
        }
        let lastError: unknown
        for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
            try {
                return await this.client.chat.completions.create(params)
            } catch (error) {
                lastError = error
                if (isToolsUnsupportedError(error)) {
                    throw error
                }
                const classified = classifyError(error, 'llm')
                if (attempt >= this.maxRetries || !classified.retriable) {
                    throw classified
                }
                const delay = this.retryBaseDelayMs * Math.pow(2, attempt)
                safeWarn(
                    `[llm] ${context} 调用失败(${classified.category})，第 ${
                        attempt + 1
                    } 次重试，等待 ${delay}ms`
                )
                await this.sleep(delay)
            }
        }
        const classified = classifyError(lastError, 'llm')
        throw classified
    }

    private async runSingleShot(
        messages: ChatMessage[]
    ): Promise<{content: string; toolCalls: number}> {
        const completion = await this.callWithRetry(
            {
                model: this.modelName,
                messages,
                temperature: this.temperature,
                top_p: 0.2
            },
            'single-shot'
        )
        const content =
            completion?.choices?.[0]?.message?.content?.toString() ?? ''
        return {content, toolCalls: 0}
    }

    private async runWithTools(
        messages: ChatMessage[],
        tools: Array<Record<string, unknown>>,
        toolExecutor: (
            name: string,
            args: Record<string, unknown>
        ) => Promise<string>
    ): Promise<{
        content: string
        toolCalls: number
        budgetExhausted: boolean
    }> {
        const conversation = [...messages]
        let toolCalls = 0
        let budgetExhausted = false
        let lastContent = ''
        const maxIterations = 12
        for (let iteration = 0; iteration < maxIterations; iteration++) {
            const completion = await this.callWithRetry(
                {
                    model: this.modelName,
                    messages: conversation,
                    temperature: this.temperature,
                    top_p: 0.2,
                    tools,
                    tool_choice: 'auto'
                },
                'tools'
            )
            const message = completion?.choices?.[0]?.message
            const content = message?.content?.toString() ?? ''
            if (content.length > 0) {
                lastContent = content
            }
            const calls = Array.isArray(message?.tool_calls)
                ? message.tool_calls
                : []
            if (calls.length === 0) {
                return {content: lastContent, toolCalls, budgetExhausted}
            }
            conversation.push({
                role: 'assistant',
                content: message?.content ?? null,
                tool_calls: calls
            })
            for (const call of calls) {
                const name = String(call?.function?.name ?? '')
                let args: Record<string, unknown> = {}
                const rawArgs = call?.function?.arguments
                if (typeof rawArgs === 'string' && rawArgs.trim().length > 0) {
                    try {
                        const parsed = JSON.parse(rawArgs)
                        if (parsed && typeof parsed === 'object') {
                            args = parsed as Record<string, unknown>
                        }
                    } catch {
                        args = {}
                    }
                } else if (rawArgs && typeof rawArgs === 'object') {
                    args = rawArgs as Record<string, unknown>
                }
                toolCalls++
                let result: string
                try {
                    result = await toolExecutor(name, args)
                } catch (error) {
                    result = `工具执行失败: ${
                        error instanceof Error ? error.message : String(error)
                    }`
                }
                if (result.includes('预算已耗尽') || result.includes('预算耗尽')) {
                    budgetExhausted = true
                }
                conversation.push({
                    role: 'tool',
                    tool_call_id: String(call?.id ?? `call-${toolCalls}`),
                    content: result
                })
            }
        }
        return {content: lastContent, toolCalls, budgetExhausted}
    }

    async reviewFile(request: LlmReviewRequest): Promise<LlmReviewResult> {
        const messages: ChatMessage[] = [
            {role: 'system', content: request.systemPrompt},
            {role: 'user', content: request.userPrompt}
        ]
        const configuredMode: ContextMode = request.contextMode ?? 'auto'
        let contextModeUsed: ContextModeUsed =
            configuredMode === 'single_shot' ? 'single_shot' : 'agent_tools'
        const tools = request.tools ?? []
        let rawContent = ''
        let toolCalls = 0
        let budgetExhausted = false

        try {
            if (
                configuredMode === 'auto' &&
                tools.length > 0 &&
                typeof request.toolExecutor === 'function'
            ) {
                try {
                    const result = await this.runWithTools(
                        messages,
                        tools,
                        request.toolExecutor
                    )
                    rawContent = result.content
                    toolCalls = result.toolCalls
                    budgetExhausted = result.budgetExhausted
                } catch (error) {
                    if (isToolsUnsupportedError(error)) {
                        contextModeUsed = 'fallback_no_tools'
                        safeWarn(
                            '[llm] 当前模型/网关不支持 tool calling，自动降级为 single_shot'
                        )
                        const fallback = await this.runSingleShot(messages)
                        rawContent = fallback.content
                    } else {
                        throw error
                    }
                }
            } else {
                contextModeUsed =
                    configuredMode === 'single_shot'
                        ? 'single_shot'
                        : 'fallback_no_tools'
                const result = await this.runSingleShot(messages)
                rawContent = result.content
            }

            const trimmed = rawContent.trim()
            if (
                trimmed === '没问题' ||
                trimmed.toUpperCase() === 'NO_ISSUES' ||
                trimmed.toUpperCase() === 'NO FINDINGS'
            ) {
                return {
                    status: 'no_findings',
                    findings: [],
                    contextModeUsed,
                    toolCalls,
                    budgetExhausted,
                    rawContent
                }
            }
            const findings = parseReviewFindingsContent(rawContent)
            return {
                status: findings.length > 0 ? 'findings' : 'no_findings',
                findings,
                contextModeUsed,
                toolCalls,
                budgetExhausted,
                rawContent
            }
        } catch (error) {
            const stepError = isStepError(error)
                ? error
                : classifyError(error, 'llm')
            if (stepError.category === 'non_json') {
                return {
                    status: 'parse_error',
                    findings: [],
                    error: stepError,
                    contextModeUsed,
                    toolCalls,
                    budgetExhausted,
                    rawContent
                }
            }
            return {
                status: 'unavailable',
                findings: [],
                error: stepError,
                contextModeUsed,
                toolCalls,
                budgetExhausted,
                rawContent
            }
        }
    }
}

export class Chat {
    private readonly client: LlmChat
    private readonly llmChatPrompt: string

    constructor(
        apiKey: string,
        modelName: string,
        llmChatPrompt: string,
        temperature: any,
        aiBaseUrl: string,
        options: Partial<LlmChatOptions> = {}
    ) {
        this.llmChatPrompt = llmChatPrompt || ''
        this.client = new LlmChat({
            apiKey,
            modelName,
            baseUrl: aiBaseUrl,
            temperature:
                typeof temperature === 'number' ? temperature : 0.2,
            ...options
        })
    }

    async reviewFile(request: LlmReviewRequest): Promise<LlmReviewResult> {
        return this.client.reviewFile(request)
    }

    async reviewCode(
        fileContent: string,
        fileName: string,
        hunks: Hunk[]
    ): Promise<ReviewResult[] | null> {
        if (!hunks || hunks.length === 0) {
            return null
        }
        const hunksDiff = hunks.map(hunk => hunk.diff).join('\n')
        const language = getLanguageFromExtension(fileName)
        const systemPrompt =
            this.llmChatPrompt.trim().length > 0
                ? this.llmChatPrompt
                : getPromptForLanguage(language)
        const userPrompt = `我提交了一个文件，请你对diff代码块进行评审\n文件名：【${fileName}】\n—————————\n文件内容：【${fileContent}】\n—————————\n待审查diff代码块：【${hunksDiff}】`
        const result = await this.client.reviewFile({
            systemPrompt,
            userPrompt,
            filePath: fileName,
            contextMode: 'single_shot'
        })
        if (result.status === 'no_findings') {
            return null
        }
        if (result.status === 'parse_error' || result.status === 'unavailable') {
            return [
                new ReviewResult(
                    fileName,
                    hunks[0].lineNumber,
                    '模型审核异常,请人工处理'
                )
            ]
        }
        const legacyResults: ReviewResult[] = []
        for (const finding of result.findings) {
            const line =
                typeof finding.line === 'number' &&
                finding.line > 0
                    ? finding.line
                    : hunks[0].lineNumber
            const comment = `**[${String(
                finding.riskLevel ?? 'info'
            )}]**\n${finding.summary ?? ''}\n\n**原因：**\n${
                finding.reason ?? ''
            }\n\n**修复建议：**\n${finding.suggestion ?? ''}`
            legacyResults.push(new ReviewResult(fileName, line, comment))
        }
        return legacyResults.length > 0 ? legacyResults : null
    }
}

export const parseReviewFindings = parseReviewFindingsContent
