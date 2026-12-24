import * as step from '@flow-step/step-toolkit'
import {classifyError, ErrorServiceContext, StepError} from './errors'

const REDACTED = '[REDACTED]'

const SENSITIVE_KEY_REGEX =
    /(token|password|passwd|secret|api[-_]?key|apikey|access[-_]?key|private[-_]?key|credential|authorization)/i
const NON_SECRET_TOKEN_KEY_REGEX =
    /(?:^|[_-])(?:prompt_?tokens|completion_?tokens|total_?tokens|input_?tokens|output_?tokens|tokens|token_?count|token_?usage)$/i

const PEM_PRIVATE_KEY_REGEX =
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g
const PEM_CERTIFICATE_REGEX =
    /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g
const BEARER_TOKEN_REGEX = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi
const KNOWN_TOKEN_PREFIX_REGEX = /\b(?:sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,})\b/g
const URL_QUERY_SECRET_REGEX =
    /([?&](?:token|access_token|api_key|apikey|secret|password|passwd|sign|signature)=)[^&#\s]+/gi
const KEY_VALUE_SECRET_REGEX =
    /(["']?)([A-Za-z0-9_-]*(?:token|password|passwd|secret|api[_-]?key|apikey|access[_-]?key|private[_-]?key|credential|authorization))\1(\s*[:=]\s*)(["']?)([^\s,"'&;}]+)\4/gi

const registeredSecrets = new Set<string>()

const ENV_SECRET_NAMES = [
    'dashscopeApikey',
    'yunxiaoToken',
    'YUNXIAO_TOKEN',
    'BAILIAN_APIKEY',
    'OPENAI_API_KEY'
]

export function registerSecret(secret?: string | null): void {
    if (typeof secret !== 'string') {
        return
    }
    const value = secret.trim()
    if (value.length >= 4) {
        registeredSecrets.add(value)
    }
}

export function clearRegisteredSecrets(): void {
    registeredSecrets.clear()
}

function collectSecrets(extraSecrets?: string[]): string[] {
    const secrets = new Set<string>()
    for (const secret of registeredSecrets) {
        secrets.add(secret)
    }
    for (const name of ENV_SECRET_NAMES) {
        const value = process.env[name]
        if (typeof value === 'string') {
            const trimmed = value.trim()
            if (trimmed.length >= 4) {
                secrets.add(trimmed)
            }
        }
    }
    for (const secret of extraSecrets ?? []) {
        if (typeof secret !== 'string') {
            continue
        }
        const trimmed = secret.trim()
        if (trimmed.length >= 4) {
            secrets.add(trimmed)
        }
    }
    return Array.from(secrets).sort((a, b) => b.length - a.length)
}

export function isSensitiveKey(key: string): boolean {
    if (!SENSITIVE_KEY_REGEX.test(key)) {
        return false
    }
    if (NON_SECRET_TOKEN_KEY_REGEX.test(key)) {
        return false
    }
    return true
}

export function redactText(text: string, extraSecrets?: string[]): string {
    if (typeof text !== 'string' || text.length === 0) {
        return text
    }
    let result = text
    for (const secret of collectSecrets(extraSecrets)) {
        if (secret.length > 0) {
            result = result.split(secret).join(REDACTED)
        }
    }
    result = result.replace(PEM_PRIVATE_KEY_REGEX, '[已脱敏私钥]')
    result = result.replace(PEM_CERTIFICATE_REGEX, '[已脱敏证书]')
    result = result.replace(BEARER_TOKEN_REGEX, `Bearer ${REDACTED}`)
    result = result.replace(KNOWN_TOKEN_PREFIX_REGEX, REDACTED)
    result = result.replace(URL_QUERY_SECRET_REGEX, `$1${REDACTED}`)
    result = result.replace(
        KEY_VALUE_SECRET_REGEX,
        (
            _match: string,
            keyQuote: string,
            key: string,
            separator: string,
            valueQuote: string
        ) => {
            if (!isSensitiveKey(key)) {
                return _match
            }
            return `${keyQuote}${key}${keyQuote}${separator}${valueQuote}${REDACTED}${valueQuote}`
        }
    )
    return result
}

function redactValue(
    value: unknown,
    secrets: string[],
    seen: WeakSet<object>
): unknown {
    if (typeof value === 'string') {
        return redactText(value, secrets)
    }
    if (value === null || typeof value !== 'object') {
        return value
    }
    if (value instanceof Date) {
        return value.toISOString()
    }
    if (value instanceof Error) {
        return `${value.name}: ${redactText(value.message, secrets)}`
    }
    if (Array.isArray(value)) {
        return value.map(item => redactValue(item, secrets, seen))
    }
    if (seen.has(value as object)) {
        return '[Circular]'
    }
    seen.add(value as object)
    const result: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        if (isSensitiveKey(key)) {
            result[key] = item === undefined || item === null || item === '' ? item : REDACTED
            continue
        }
        result[key] = redactValue(item, secrets, seen)
    }
    return result
}

export function redactObject<T>(value: T, extraSecrets?: string[]): T {
    const secrets = collectSecrets(extraSecrets)
    return redactValue(value, secrets, new WeakSet<object>()) as T
}

export function sanitizeUrl(url: string, extraSecrets?: string[]): string {
    return redactText(url, extraSecrets)
}

export interface LogSink {
    info(message: string): void
    warning(message: string): void
    error(message: string): void
    debug?(message: string): void
}

const flowSink: LogSink = {
    info(message: string) {
        step.info(message)
    },
    warning(message: string) {
        step.warning(message)
    },
    error(message: string) {
        step.error(message)
    },
    debug(message: string) {
        step.debug(message)
    }
}

let activeDefaultSink: LogSink = flowSink

export function setDefaultLogSink(sink: LogSink | null): void {
    activeDefaultSink = sink ?? flowSink
}

const defaultSink: LogSink = {
    info(message: string) {
        activeDefaultSink.info(message)
    },
    warning(message: string) {
        activeDefaultSink.warning(message)
    },
    error(message: string) {
        activeDefaultSink.error(message)
    },
    debug(message: string) {
        if (typeof activeDefaultSink.debug === 'function') {
            activeDefaultSink.debug(message)
        }
    }
}

export interface LoggerOptions {
    secrets?: string[]
    sink?: LogSink
}

function formatArg(arg: unknown): string {
    if (typeof arg === 'string') {
        return arg
    }
    if (arg instanceof Error) {
        return `${arg.name}: ${arg.message}`
    }
    try {
        return JSON.stringify(arg)
    } catch {
        return String(arg)
    }
}

export function createLogger(options: LoggerOptions = {}) {
    const sink = options.sink ?? defaultSink
    const secrets = options.secrets
    const write = (level: keyof LogSink, args: unknown[]) => {
        const raw = args.map(formatArg).join(' ')
        const message = redactText(raw, secrets)
        const fn = sink[level]
        if (typeof fn === 'function') {
            ;(fn as (message: string) => void).call(sink, message)
        }
    }
    return {
        info: (...args: unknown[]) => write('info', args),
        warn: (...args: unknown[]) => write('warning', args),
        error: (...args: unknown[]) => write('error', args),
        debug: (...args: unknown[]) => write('debug', args)
    }
}

export const logger = createLogger()

export function safeInfo(...args: unknown[]): void {
    logger.info(...args)
}

export function safeWarn(...args: unknown[]): void {
    logger.warn(...args)
}

export function safeError(...args: unknown[]): void {
    logger.error(...args)
}

export function safeDebug(...args: unknown[]): void {
    logger.debug(...args)
}

export interface LogErrorOptions {
    file?: string
    tool?: string
    secrets?: string[]
    sink?: LogSink
}

export function logError(
    error: unknown,
    context?: ErrorServiceContext,
    options: LogErrorOptions = {}
): StepError {
    const stepError = classifyError(error, context)
    const log = createLogger({secrets: options.secrets, sink: options.sink})
    const location = options.file ? ` [${options.file}]` : ''
    log.error(`${stepError.category}${location}: ${stepError.message}`)
    return stepError
}
