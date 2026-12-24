import picomatch from 'picomatch'

export const DEFAULT_IGNORE_PATTERNS: string[] = [
    '.git/**',
    'node_modules/**',
    'vendor/**',
    'dist/**',
    'build/**',
    'coverage/**',
    '**/*.min.js',
    'package-lock.json',
    'yarn.lock',
    'pnpm-lock.yaml',
    '**/*.png',
    '**/*.jpg',
    '**/*.jpeg',
    '**/*.gif',
    '**/*.webp',
    '**/*.ico',
    '**/*.svg',
    '**/*.pdf',
    '**/*.zip',
    '**/*.tar',
    '**/*.gz',
    '**/*.7z',
    '**/*.jar',
    '**/*.class',
    '**/*.exe',
    '**/*.dll',
    '**/*.so',
    '**/*.dylib',
    '**/*.woff',
    '**/*.woff2',
    '**/*.ttf',
    '**/*.eot',
    '**/*.mp3',
    '**/*.mp4',
    '**/*.mov',
    '**/*.avi',
    '**/*.sqlite',
    '**/*.db'
]

export interface IgnoreRule {
    raw: string
    pattern: string
    negated: boolean
    anchored: boolean
    matcher: (filePath: string) => boolean
    invalid?: string
}

export interface IgnoreMatchResult {
    ignored: boolean
    pattern?: string
    negated?: boolean
    reason?: string
}

export interface IgnoreMatcher {
    rules: IgnoreRule[]
    warnings: string[]
    match(filePath: string): IgnoreMatchResult
    isIgnored(filePath: string): boolean
}

export function normalizeRepoPath(filePath: string): string {
    if (typeof filePath !== 'string') {
        return ''
    }
    let normalized = filePath.trim().replace(/\\/g, '/')
    while (normalized.startsWith('./')) {
        normalized = normalized.slice(2)
    }
    normalized = normalized.replace(/\/+/g, '/')
    if (normalized.startsWith('/')) {
        normalized = normalized.slice(1)
    }
    return normalized
}

interface CompiledPattern {
    pattern: string
    anchored: boolean
    basename: boolean
    matcher: ((filePath: string) => boolean) | null
    invalid?: string
    cosmetic?: string
}

function compilePattern(
    rawPattern: string,
    options: {nocase?: boolean} = {}
): CompiledPattern {
    let pattern = rawPattern.trim()
    if (pattern.startsWith('!')) {
        pattern = pattern.slice(1).trim()
    }
    const anchored = pattern.startsWith('/')
    if (anchored) {
        pattern = pattern.slice(1)
    }
    if (pattern.endsWith('/')) {
        pattern = `${pattern}**`
    }
    const basename = !anchored && !pattern.includes('/')
    if (pattern.length === 0) {
        return {
            pattern,
            anchored,
            basename,
            matcher: null,
            invalid: `忽略模式为空: ${rawPattern}`,
            cosmetic: rawPattern
        }
    }
    try {
        const matcher = picomatch(pattern, {
            dot: true,
            basename,
            nocase: options.nocase === true
        })
        return {pattern, anchored, basename, matcher}
    } catch (error) {
        return {
            pattern,
            anchored,
            basename,
            matcher: null,
            invalid: `非法 glob 模式 "${rawPattern}": ${
                error instanceof Error ? error.message : String(error)
            }`
        }
    }
}

export function matchGlobPattern(
    filePath: string,
    pattern: string,
    options: {nocase?: boolean} = {}
): boolean {
    const normalizedPath = normalizeRepoPath(filePath)
    if (!normalizedPath) {
        return false
    }
    const compiled = compilePattern(pattern, options)
    if (!compiled.matcher) {
        return false
    }
    try {
        return compiled.matcher(normalizedPath)
    } catch {
        return false
    }
}

export function createIgnoreMatcher(
    options:
        | string[]
        | {
              defaultPatterns?: string[]
              repoPatterns?: string[]
              stepPatterns?: string[]
              patterns?: string[]
              warn?: (message: string) => void
          } = {}
): IgnoreMatcher {
    const warnings: string[] = []
    const warn = (message: string): void => {
        warnings.push(message)
        if (
            !Array.isArray(options) &&
            typeof options === 'object' &&
            options !== null &&
            typeof options.warn === 'function'
        ) {
            options.warn(message)
        }
    }

    let rawPatterns: string[] = []
    if (Array.isArray(options)) {
        rawPatterns = options.slice()
    } else {
        const defaultPatterns =
            options.defaultPatterns !== undefined
                ? options.defaultPatterns
                : DEFAULT_IGNORE_PATTERNS
        rawPatterns = [
            ...defaultPatterns,
            ...(options.repoPatterns ?? []),
            ...(options.stepPatterns ?? []),
            ...(options.patterns ?? [])
        ]
    }

    const rules: IgnoreRule[] = []
    for (const raw of rawPatterns) {
        if (typeof raw !== 'string') {
            continue
        }
        const trimmed = raw.trim()
        if (trimmed.length === 0) {
            continue
        }
        const negated = trimmed.startsWith('!')
        const compiled = compilePattern(trimmed)
        if (!compiled.matcher || compiled.invalid) {
            warn(compiled.invalid ?? `非法忽略模式: ${trimmed}`)
            continue
        }
        rules.push({
            raw: trimmed,
            pattern: compiled.pattern,
            negated,
            anchored: compiled.anchored,
            matcher: compiled.matcher
        })
    }

    const match = (filePath: string): IgnoreMatchResult => {
        const normalized = normalizeRepoPath(filePath)
        if (!normalized) {
            return {ignored: false}
        }
        let ignored = false
        let matchedPattern: string | undefined
        let matchedNegated: boolean | undefined
        for (const rule of rules) {
            let matched = false
            try {
                matched = rule.matcher(normalized)
            } catch {
                matched = false
            }
            if (matched) {
                ignored = !rule.negated
                matchedPattern = rule.raw
                matchedNegated = rule.negated
            }
        }
        if (!matchedPattern) {
            return {ignored: false}
        }
        return {
            ignored,
            pattern: matchedPattern,
            negated: matchedNegated,
            reason: ignored
                ? `matched ignore rule: ${matchedPattern}`
                : `re-included by negated rule: ${matchedPattern}`
        }
    }

    return {
        rules,
        warnings,
        match,
        isIgnored(filePath: string): boolean {
            return match(filePath).ignored
        }
    }
}

export function mergeIgnorePatterns(options: {
    defaultPatterns?: string[]
    repoPatterns?: string[]
    stepPatterns?: string[]
}): string[] {
    const defaultPatterns =
        options.defaultPatterns !== undefined
            ? options.defaultPatterns
            : DEFAULT_IGNORE_PATTERNS
    return [
        ...defaultPatterns,
        ...(options.repoPatterns ?? []),
        ...(options.stepPatterns ?? [])
    ]
}

export function parseGlobList(input: string | string[]): string[] {
    const lines = Array.isArray(input) ? input : input.split(/\r?\n/)
    return lines.map(item => item.trim()).filter(item => item.length > 0)
}
