import axios, {
    AxiosAdapter,
    AxiosRequestConfig,
    AxiosResponse
} from 'axios'
import {
    CODEUP_MOCKS_DIR,
    LLM_MOCKS_DIR,
    loadCodeupMock,
    loadLlmMock,
    llmMockPath
} from './fixtures'

export interface MockAxiosError extends Error {
    isAxiosError: boolean
    status?: number
    code?: string
    config?: AxiosRequestConfig
    response?: AxiosResponse
}

export function createAxiosError(
    config: AxiosRequestConfig | undefined,
    status: number | undefined,
    data: any,
    message?: string,
    code?: string
): MockAxiosError {
    const resolvedMessage =
        message ||
        (data && typeof data === 'object' && 'errorMessage' in data
            ? String(data.errorMessage)
            : data && typeof data === 'object' && 'error' in data && data.error?.message
              ? String(data.error.message)
              : status
                ? `Request failed with status code ${status}`
                : 'Request failed')
    const error = new Error(resolvedMessage) as MockAxiosError
    error.name = 'AxiosError'
    error.isAxiosError = true
    error.status = status
    if (code) {
        error.code = code
    }
    if (config) {
        error.config = config
    }
    if (status !== undefined) {
        error.response = {
            data,
            status,
            statusText: String(status),
            headers: {'content-type': 'application/json'},
            config: config as any,
            request: {}
        } as AxiosResponse
    }
    return error
}

export function createTimeoutError(
    message = 'Request timed out'
): MockAxiosError {
    return createAxiosError(undefined, undefined, undefined, message, 'ETIMEDOUT')
}

export function createOpenAIError(
    status: number,
    data: any,
    message?: string
): Error & {status?: number; type?: string; code?: string} {
    const errorBody =
        data && typeof data === 'object' && data.error ? data.error : data ?? {}
    const error = new Error(
        message ||
            (typeof errorBody.message === 'string'
                ? errorBody.message
                : `OpenAI request failed with status ${status}`)
    ) as Error & {status?: number; type?: string; code?: string}
    error.name = 'APIError'
    error.status = status
    if (typeof errorBody.type === 'string') {
        error.type = errorBody.type
    }
    if (typeof errorBody.code === 'string') {
        error.code = errorBody.code
    }
    return error
}

export interface AxiosMockRequest {
    method: string
    url: string
    config: AxiosRequestConfig
    data: any
    headers: Record<string, any>
}

export interface AxiosMockResult {
    status?: number
    data?: any
    headers?: Record<string, string>
}

export type AxiosMockHandler = (
    request: AxiosMockRequest
) => AxiosMockResult | Promise<AxiosMockResult>

export interface AxiosMockHandle {
    requests: AxiosMockRequest[]
    restore(): void
    setHandler(handler: AxiosMockHandler): void
}

function normalizeRequest(config: AxiosRequestConfig): AxiosMockRequest {
    let data: any = config.data
    if (typeof data === 'string' && data.length > 0) {
        try {
            data = JSON.parse(data)
        } catch {
            data = config.data
        }
    }
    return {
        method: String(config.method ?? 'get').toLowerCase(),
        url: String(config.url ?? ''),
        config,
        data,
        headers: (config.headers ?? {}) as Record<string, any>
    }
}

function makeAxiosResponse(
    config: AxiosRequestConfig,
    result: AxiosMockResult
): AxiosResponse {
    const status = result.status ?? 200
    return {
        data: result.data,
        status,
        statusText: String(status),
        headers: {
            'content-type': 'application/json',
            ...(result.headers ?? {})
        },
        config: config as any,
        request: {}
    } as AxiosResponse
}

export function installAxiosMock(
    handler: AxiosMockHandler = () => ({status: 200, data: {}})
): AxiosMockHandle {
    const previousAdapter = (axios.defaults as any).adapter
    const requests: AxiosMockRequest[] = []
    let currentHandler = handler

    const adapter: AxiosAdapter = async (config: AxiosRequestConfig) => {
        const request = normalizeRequest(config)
        requests.push(request)
        const result = await currentHandler(request)
        return makeAxiosResponse(config, result)
    }

    ;(axios.defaults as any).adapter = adapter

    return {
        requests,
        restore(): void {
            ;(axios.defaults as any).adapter = previousAdapter
        },
        setHandler(nextHandler: AxiosMockHandler): void {
            currentHandler = nextHandler
        }
    }
}

export type CodeupRoute =
    | 'diffPatches'
    | 'compare'
    | 'mergeRequest'
    | 'fileBlob'
    | 'commentsList'
    | 'createComment'
    | 'unknown'

export interface CodeupMockError {
    status?: number
    body?: any
    message?: string
    timeout?: boolean
    code?: string
    delayMs?: number
}

export type CodeupResponseResolver =
    | any
    | ((request: AxiosMockRequest, route: CodeupRoute) => any | Promise<any>)

export interface CodeupMockOptions {
    responses?: Partial<Record<CodeupRoute, CodeupResponseResolver>>
    errors?: Partial<Record<CodeupRoute, CodeupMockError | undefined>>
    fileContents?: Record<string, string>
    delayMs?: number
}

export interface CodeupMockHandle extends AxiosMockHandle {
    setResponse(route: CodeupRoute, resolver: CodeupResponseResolver): void
    setError(route: CodeupRoute, error: CodeupMockError | undefined): void
    routeOf(request: AxiosMockRequest): CodeupRoute
}

function detectCodeupRoute(request: AxiosMockRequest): CodeupRoute {
    const url = request.url
    if (url.includes('/diffs/patches')) {
        return 'diffPatches'
    }
    if (url.includes('/comments/list')) {
        return 'commentsList'
    }
    if (/\/changeRequests\/[^/]+\/comments(?:\?|$)/.test(url)) {
        return 'createComment'
    }
    if (url.includes('/compares')) {
        return 'compare'
    }
    if (url.includes('/files/')) {
        return 'fileBlob'
    }
    if (
        /\/changeRequests\/[^/?]+(?:\?|$)/.test(url) &&
        !url.includes('/comments') &&
        !url.includes('/diffs')
    ) {
        return 'mergeRequest'
    }
    return 'unknown'
}

function defaultCodeupResponses(): Record<string, any> {
    return {
        diffPatches: loadCodeupMock('diffs-patches'),
        compare: loadCodeupMock('compares'),
        mergeRequest: loadCodeupMock('mr-detail'),
        fileBlob: loadCodeupMock('file-blob'),
        commentsList: loadCodeupMock('comments-list'),
        createComment: loadCodeupMock('create-comment-ok')
    }
}

function extractFilePathFromUrl(url: string): string {
    const match = url.match(/\/files\/([^?]+)/)
    if (!match) {
        return ''
    }
    try {
        return decodeURIComponent(match[1])
    } catch {
        return match[1]
    }
}

function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms))
}

export function installCodeupMock(
    options: CodeupMockOptions = {}
): CodeupMockHandle {
    const defaults = defaultCodeupResponses()
    const responses: Partial<Record<CodeupRoute, CodeupResponseResolver>> = {
        ...defaults,
        ...(options.responses ?? {})
    }
    const errors: Partial<Record<CodeupRoute, CodeupMockError | undefined>> = {
        ...(options.errors ?? {})
    }

    const routeOf = (request: AxiosMockRequest): CodeupRoute =>
        detectCodeupRoute(request)

    const handle = installAxiosMock(async request => {
        const route = routeOf(request)
        if (options.delayMs && options.delayMs > 0) {
            await sleep(options.delayMs)
        }
        const errorConfig = errors[route]
        if (errorConfig) {
            if (errorConfig.delayMs && errorConfig.delayMs > 0) {
                await sleep(errorConfig.delayMs)
            }
            if (errorConfig.timeout) {
                throw createAxiosError(
                    request.config,
                    undefined,
                    undefined,
                    errorConfig.message ?? 'Codeup request timeout',
                    errorConfig.code ?? 'ETIMEDOUT'
                )
            }
            const status = errorConfig.status ?? 500
            throw createAxiosError(
                request.config,
                status,
                errorConfig.body ?? loadCodeupMock('error-server'),
                errorConfig.message,
                errorConfig.code
            )
        }

        let resolver = responses[route]
        if (resolver === undefined) {
            resolver = defaults[route] ?? {}
        }
        if (route === 'fileBlob' && options.fileContents) {
            const filePath = extractFilePathFromUrl(request.url)
            if (Object.prototype.hasOwnProperty.call(options.fileContents, filePath)) {
                return {
                    status: 200,
                    data: {
                        filePath,
                        ref: '',
                        encoding: 'text',
                        content: options.fileContents[filePath]
                    }
                }
            }
        }
        const data =
            typeof resolver === 'function'
                ? await (resolver as (
                      request: AxiosMockRequest,
                      route: CodeupRoute
                  ) => any | Promise<any>)(request, route)
                : resolver
        return {status: 200, data}
    }) as CodeupMockHandle

    handle.routeOf = routeOf
    handle.setResponse = (route, resolver) => {
        responses[route] = resolver
    }
    handle.setError = (route, error) => {
        errors[route] = error
    }
    return handle
}

export interface LlmFixtureOutcome {
    name: string
    kind: 'response' | 'error' | 'timeout'
    response?: any
    status?: number
    error?: Error
}

export function getLlmFixtureOutcome(name: string): LlmFixtureOutcome {
    const raw = loadLlmMock<any>(name)
    if (raw && raw.mockBehavior === 'timeout') {
        return {
            name,
            kind: 'timeout',
            error: createTimeoutError(
                `Mocked LLM timeout from ${llmMockPath(name)}`
            )
        }
    }
    if (raw && raw.error) {
        const status = name.includes('rate-limit') ? 429 : 503
        return {
            name,
            kind: 'error',
            status,
            error: createOpenAIError(status, raw)
        }
    }
    return {name, kind: 'response', response: raw}
}

export interface MockOpenAIClient {
    chat: {
        completions: {
            create: (params: MockOpenAIRequest) => Promise<any>
        }
    }
    calls: MockOpenAIRequest[]
}

export interface MockOpenAIRequest {
    model?: string
    messages?: any[]
    tools?: any[]
    [key: string]: any
}

export type MockOpenAIResponder = (
    params: MockOpenAIRequest,
    callIndex: number
) => any | Promise<any>

export function createMockOpenAI(
    responder: MockOpenAIResponder
): MockOpenAIClient {
    const calls: MockOpenAIRequest[] = []
    return {
        chat: {
            completions: {
                async create(params: MockOpenAIRequest): Promise<any> {
                    const callIndex = calls.length
                    calls.push(params)
                    return responder(params, callIndex)
                }
            }
        },
        calls
    }
}

export function createMockOpenAIFromFixtures(
    fixtures: string | string[]
): MockOpenAIClient {
    const names = Array.isArray(fixtures) ? fixtures : [fixtures]
    const outcomes = names.map(name => getLlmFixtureOutcome(name))
    return createMockOpenAI(async (_params, callIndex) => {
        const outcome = outcomes[Math.min(callIndex, outcomes.length - 1)]
        if (!outcome) {
            throw new Error('No LLM mock fixture configured')
        }
        if (outcome.kind === 'response') {
            return outcome.response
        }
        throw outcome.error ?? createTimeoutError()
    })
}

export interface MockChatCompletionResponse {
    id: string
    object: 'chat.completion'
    created: number
    model: string
    choices: Array<{
        index: number
        message: {
            role: 'assistant'
            content: string | null
            tool_calls?: any[]
        }
        finish_reason: string
    }>
}

export function createChatCompletionResponse(
    content: string,
    options: {model?: string; toolCalls?: any[]} = {}
): MockChatCompletionResponse {
    return {
        id: `chatcmpl-mock-${Date.now()}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: options.model ?? 'deepseek-v3',
        choices: [
            {
                index: 0,
                message: {
                    role: 'assistant',
                    content,
                    ...(options.toolCalls
                        ? {tool_calls: options.toolCalls}
                        : {})
                },
                finish_reason: options.toolCalls ? 'tool_calls' : 'stop'
            }
        ]
    }
}

export function getMockFixtureDirs(): {
    llm: string
    codeup: string
} {
    return {llm: LLM_MOCKS_DIR, codeup: CODEUP_MOCKS_DIR}
}
