import type {ReviewError} from '../types'

export type ErrorCategory =
    | 'config_error'
    | 'model_unavailable'
    | 'rate_limit'
    | 'timeout'
    | 'non_json'
    | 'codeup_permission'
    | 'codeup_api'
    | 'unknown'

export type ErrorServiceContext = 'llm' | 'codeup' | 'config' | 'general'

export interface StepErrorOptions {
    retriable?: boolean
    statusCode?: number
    file?: string
    tool?: string
    cause?: unknown
}

export class StepError extends Error {
    readonly category: ErrorCategory
    readonly retriable: boolean
    readonly statusCode?: number
    readonly file?: string
    readonly tool?: string

    constructor(
        category: ErrorCategory,
        message: string,
        options: StepErrorOptions = {}
    ) {
        super(message)
        this.name = 'StepError'
        this.category = category
        this.retriable = options.retriable ?? false
        this.statusCode = options.statusCode
        this.file = options.file
        this.tool = options.tool
        if (options.cause !== undefined) {
            ;(this as Error & {cause?: unknown}).cause = options.cause
        }
        Object.setPrototypeOf(this, StepError.prototype)
    }
}

export function isStepError(value: unknown): value is StepError {
    return value instanceof StepError
}

export function configError(
    message: string,
    options: Omit<StepErrorOptions, 'retriable'> = {}
): StepError {
    return new StepError('config_error', message, {...options, retriable: false})
}

export function modelUnavailableError(
    message: string,
    options: Omit<StepErrorOptions, 'retriable'> & {retriable?: boolean} = {}
): StepError {
    return new StepError('model_unavailable', message, {
        ...options,
        retriable: options.retriable ?? false
    })
}

export function rateLimitError(
    message: string,
    options: Omit<StepErrorOptions, 'retriable'> = {}
): StepError {
    return new StepError('rate_limit', message, {...options, retriable: true})
}

export function timeoutError(
    message: string,
    options: Omit<StepErrorOptions, 'retriable'> = {}
): StepError {
    return new StepError('timeout', message, {...options, retriable: true})
}

export function nonJsonError(
    message: string,
    options: Omit<StepErrorOptions, 'retriable'> = {}
): StepError {
    return new StepError('non_json', message, {...options, retriable: false})
}

export function codeupPermissionError(
    message: string,
    options: Omit<StepErrorOptions, 'retriable'> = {}
): StepError {
    return new StepError('codeup_permission', message, {
        ...options,
        retriable: false
    })
}

export function codeupApiError(
    message: string,
    options: Omit<StepErrorOptions, 'retriable'> & {retriable?: boolean} = {}
): StepError {
    return new StepError('codeup_api', message, {
        ...options,
        retriable: options.retriable ?? false
    })
}

interface ErrorShape {
    status?: number
    statusCode?: number
    code?: string
    type?: string
    name?: string
    message?: string
    response?: {
        status?: number
        data?: unknown
    }
    error?: {
        code?: string
        type?: string
        message?: string
    }
}

function asShape(error: unknown): ErrorShape {
    if (error && typeof error === 'object') {
        return error as ErrorShape
    }
    return {message: String(error)}
}

function statusOf(shape: ErrorShape): number | undefined {
    const status = shape.status ?? shape.response?.status ?? shape.statusCode
    return typeof status === 'number' ? status : undefined
}

function messageOf(shape: ErrorShape): string {
    if (typeof shape.message === 'string' && shape.message.length > 0) {
        return shape.message
    }
    if (typeof shape.error?.message === 'string') {
        return shape.error.message
    }
    return String(shape)
}

function codeOf(shape: ErrorShape): string {
    return String(shape.code ?? shape.error?.code ?? '').toLowerCase()
}

function typeOf(shape: ErrorShape): string {
    return String(shape.type ?? shape.error?.type ?? '').toLowerCase()
}

function nameOf(shape: ErrorShape): string {
    return String(shape.name ?? '').toLowerCase()
}

function isNetworkError(code: string): boolean {
    return [
        'econnrefused',
        'econnreset',
        'enotfound',
        'eai_again',
        'ehostunreach',
        'enetunreach',
        'socket hang up'
    ].some(item => code.includes(item))
}

function isTimeout(shape: ErrorShape): boolean {
    const code = codeOf(shape)
    const name = nameOf(shape)
    const message = messageOf(shape).toLowerCase()
    return (
        ['etimedout', 'econnaborted', 'abort_err', 'err_canceled'].includes(
            code
        ) ||
        name.includes('timeout') ||
        message.includes('timeout') ||
        message.includes('timed out') ||
        message.includes('time out')
    )
}

function isRateLimit(shape: ErrorShape): boolean {
    const code = codeOf(shape)
    const type = typeOf(shape)
    const message = messageOf(shape).toLowerCase()
    const status = statusOf(shape)
    return (
        status === 429 ||
        code.includes('rate_limit') ||
        code.includes('ratelimit') ||
        code.includes('toomanyrequests') ||
        code.includes('too_many_requests') ||
        type.includes('rate_limit') ||
        message.includes('rate limit') ||
        message.includes('too many requests') ||
        message.includes('429')
    )
}

function isNonJson(shape: ErrorShape): boolean {
    const code = codeOf(shape)
    const message = messageOf(shape).toLowerCase()
    return (
        code.includes('non_json') ||
        nameOf(shape).includes('syntaxerror') ||
        message.includes('unexpected token') ||
        message.includes('not valid json') ||
        message.includes('invalid json') ||
        message.includes('json parse') ||
        message.includes('no json') ||
        (message.includes('json') && message.includes('parse'))
    )
}

function isConfigShape(shape: ErrorShape): boolean {
    const message = messageOf(shape).toLowerCase()
    return (
        message.includes('yaml') ||
        message.includes('unknown rule pack') ||
        message.includes('未知规则包') ||
        message.includes('invalid config') ||
        message.includes('config error') ||
        message.includes('配置错误') ||
        message.includes('missing required')
    )
}

export function resolveServiceContext(
    context: ErrorServiceContext | {service?: ErrorServiceContext} | undefined
): ErrorServiceContext {
    if (!context) {
        return 'general'
    }
    if (typeof context === 'string') {
        return context
    }
    return context.service ?? 'general'
}

export function classifyError(
    error: unknown,
    context?: ErrorServiceContext | {service?: ErrorServiceContext}
): StepError {
    if (isStepError(error)) {
        return error
    }
    const service = resolveServiceContext(context)
    const shape = asShape(error)
    const status = statusOf(shape)
    const code = codeOf(shape)
    const message = messageOf(shape)
    const lower = message.toLowerCase()

    if (isNonJson(shape)) {
        return nonJsonError(message, {cause: error, statusCode: status})
    }
    if (isRateLimit(shape)) {
        return rateLimitError(message, {cause: error, statusCode: status})
    }
    if (isTimeout(shape)) {
        return timeoutError(message, {cause: error, statusCode: status})
    }

    if (service === 'config' || (service === 'general' && isConfigShape(shape))) {
        return configError(message, {cause: error, statusCode: status})
    }

    const permissionSignal =
        status === 401 ||
        status === 403 ||
        code.includes('forbidden') ||
        code.includes('unauthorized') ||
        code.includes('permission') ||
        lower.includes('does not have permission') ||
        lower.includes('forbidden') ||
        lower.includes('unauthorized')
    if (permissionSignal) {
        if (service === 'codeup') {
            return codeupPermissionError(message, {
                cause: error,
                statusCode: status
            })
        }
        return modelUnavailableError(message, {
            cause: error,
            statusCode: status,
            retriable: false
        })
    }

    const retriable =
        (status !== undefined && status >= 500) ||
        isNetworkError(code) ||
        isNetworkError(lower)
    const unavailableMessage = isNetworkError(code) ||
        isNetworkError(lower) ||
        lower.includes('service unavailable') ||
        lower.includes('overloaded') ||
        (status !== undefined && status >= 500)

    if (service === 'codeup') {
        if (unavailableMessage || status !== undefined) {
            return codeupApiError(message, {
                cause: error,
                statusCode: status,
                retriable
            })
        }
        return codeupApiError(message, {cause: error, retriable: false})
    }

    if (service === 'llm') {
        if (unavailableMessage || status !== undefined) {
            return modelUnavailableError(message, {
                cause: error,
                statusCode: status,
                retriable
            })
        }
        return modelUnavailableError(message, {
            cause: error,
            retriable: false
        })
    }

    if (unavailableMessage) {
        return modelUnavailableError(message, {
            cause: error,
            statusCode: status,
            retriable
        })
    }

    return new StepError('unknown', message, {
        retriable,
        statusCode: status,
        cause: error
    })
}

export function toReviewError(
    error: unknown,
    context?: ErrorServiceContext | {service?: ErrorServiceContext},
    extra: {file?: string; tool?: string} = {}
): ReviewError {
    const stepError = classifyError(error, context)
    const result: ReviewError = {
        category: stepError.category,
        message: stepError.message,
        retriable: stepError.retriable
    }
    if (stepError.statusCode !== undefined) {
        result.statusCode = stepError.statusCode
    }
    const file = extra.file ?? stepError.file
    if (file) {
        result.file = file
    }
    const tool = extra.tool ?? stepError.tool
    if (tool) {
        result.tool = tool
    }
    return result
}
