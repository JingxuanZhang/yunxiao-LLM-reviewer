import * as fs from 'fs'
import * as path from 'path'
import fg from 'fast-glob'
import {IParams} from './params'
import {normalizeRepoPath} from './ignore'

export interface RepoFileProvider {
    kind: 'local' | 'codeup' | 'none'
    rootPath?: string
    readFile(filePath: string): Promise<string | null>
    listFiles(options?: {
        glob?: string
        maxResults?: number
    }): Promise<string[]>
    exists(filePath: string): Promise<boolean>
}

export interface CodeupReadable {
    getFileContent(filePath: string, ref: string): Promise<string | null>
    listRepositoryFiles(ref: string): Promise<string[]>
}

function resolveWithinRoot(rootPath: string, filePath: string): string | null {
    const normalized = normalizeRepoPath(filePath)
    if (
        !normalized ||
        normalized.startsWith('/') ||
        /^[A-Za-z]:/.test(normalized)
    ) {
        return null
    }
    const segments = normalized.split('/')
    if (segments.some(segment => segment === '..')) {
        return null
    }
    const rootResolved = path.resolve(rootPath)
    const target = path.resolve(rootResolved, normalized)
    if (target !== rootResolved && !target.startsWith(rootResolved + path.sep)) {
        return null
    }
    return target
}

export class LocalRepoProvider implements RepoFileProvider {
    readonly kind = 'local' as const
    readonly rootPath: string
    private readonly rootRealPath: string
    private fileListCache?: string[]

    constructor(rootPath: string) {
        this.rootPath = path.resolve(rootPath)
        let realPath = this.rootPath
        try {
            realPath = fs.realpathSync(this.rootPath)
        } catch {
            realPath = this.rootPath
        }
        this.rootRealPath = realPath
    }

    async readFile(filePath: string): Promise<string | null> {
        const target = resolveWithinRoot(this.rootPath, filePath)
        if (!target) {
            return null
        }
        try {
            const realTarget = await fs.promises.realpath(target)
            if (
                realTarget !== this.rootRealPath &&
                !realTarget.startsWith(this.rootRealPath + path.sep)
            ) {
                return null
            }
            const stat = await fs.promises.stat(realTarget)
            if (!stat.isFile() || stat.size > 20 * 1024 * 1024) {
                return null
            }
            return await fs.promises.readFile(realTarget, 'utf8')
        } catch {
            return null
        }
    }

    async exists(filePath: string): Promise<boolean> {
        const target = resolveWithinRoot(this.rootPath, filePath)
        if (!target) {
            return false
        }
        try {
            await fs.promises.access(target)
            return true
        } catch {
            return false
        }
    }

    async listFiles(
        options: {glob?: string; maxResults?: number} = {}
    ): Promise<string[]> {
        if (!options.glob) {
            if (!this.fileListCache) {
                this.fileListCache = await this.scanAllFiles()
            }
            return limitResults(this.fileListCache, options.maxResults)
        }
        const files = await this.scanPattern(options.glob)
        return limitResults(files, options.maxResults)
    }

    private async scanAllFiles(): Promise<string[]> {
        try {
            return await this.scanPattern('**/*')
        } catch {
            return []
        }
    }

    private async scanPattern(pattern: string): Promise<string[]> {
        const entries = await fg(pattern, {
            cwd: this.rootPath,
            dot: true,
            onlyFiles: true,
            followSymbolicLinks: false,
            ignore: ['.git/**'],
            suppressErrors: true
        })
        return entries
            .map(entry => normalizeRepoPath(entry))
            .filter(Boolean)
            .sort()
    }
}

class CodeupRepoProvider implements RepoFileProvider {
    readonly kind = 'codeup' as const
    readonly rootPath = undefined
    private readonly client: CodeupReadable
    private readonly ref: string
    private fileListCache?: string[]

    constructor(client: CodeupReadable, ref: string) {
        this.client = client
        this.ref = ref
    }

    async readFile(filePath: string): Promise<string | null> {
        try {
            return await this.client.getFileContent(filePath, this.ref)
        } catch {
            return null
        }
    }

    async exists(filePath: string): Promise<boolean> {
        const content = await this.readFile(filePath)
        return content !== null
    }

    async listFiles(
        options: {glob?: string; maxResults?: number} = {}
    ): Promise<string[]> {
        if (!this.fileListCache) {
            try {
                this.fileListCache = (await this.client.listRepositoryFiles(this.ref))
                    .map(item => normalizeRepoPath(item))
                    .filter(Boolean)
                    .sort()
            } catch {
                this.fileListCache = []
            }
        }
        let files = this.fileListCache
        if (options.glob) {
            const fgLib = await import('fast-glob')
            const matcher = fgLib.default
            const matched = await matcher([options.glob], {
                cwd: '/',
                dot: true,
                onlyFiles: true,
                followSymbolicLinks: false,
                unique: true
            }).catch(() => [])
            const allowed = new Set(
                matched.map(item => normalizeRepoPath(item.replace(/^\/+/, '')))
            )
            files = files.filter(file => allowed.has(file))
        }
        return limitResults(files, options.maxResults)
    }
}

class NoneRepoProvider implements RepoFileProvider {
    readonly kind = 'none' as const
    readonly rootPath = undefined

    async readFile(): Promise<string | null> {
        return null
    }

    async exists(): Promise<boolean> {
        return false
    }

    async listFiles(): Promise<string[]> {
        return []
    }
}

function limitResults(files: string[], maxResults?: number): string[] {
    if (maxResults === undefined || maxResults <= 0) {
        return files
    }
    return files.slice(0, maxResults)
}

export function resolveRepoRoot(params: Partial<IParams>): string | null {
    const candidates: string[] = []
    if (params.projectDir) {
        candidates.push(params.projectDir)
    }
    if (params.workSpace) {
        candidates.push(params.workSpace)
    }
    const sourceId = extractSourceId(params)
    if (sourceId) {
        candidates.push(path.join('/root/workspace', sourceId))
    }
    for (const candidate of candidates) {
        try {
            const resolved = path.resolve(candidate)
            if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
                return resolved
            }
        } catch {
            // ignore invalid candidate
        }
    }
    return null
}

function extractSourceId(params: Partial<IParams>): string | null {
    const sources = params.sources
    if (!sources || !params.source) {
        return null
    }
    try {
        const parsed = JSON.parse(sources) as Array<Record<string, unknown>>
        const matched = parsed.find(item => item.name === params.source)
        if (!matched) {
            return null
        }
        const data = matched.data as Record<string, unknown> | undefined
        const candidate =
            data?.source_id ?? data?.sourceId ?? data?.id ?? matched.source_id
        return typeof candidate === 'string' && candidate.trim().length > 0
            ? candidate.trim()
            : null
    } catch {
        return null
    }
}

export interface CreateRepoProviderOptions {
    params?: Partial<IParams>
    repoDir?: string
    codeupClient?: CodeupReadable
    ref?: string
}

export function createRepoProvider(
    options: CreateRepoProviderOptions
): RepoFileProvider {
    if (options.repoDir) {
        try {
            if (
                fs.existsSync(options.repoDir) &&
                fs.statSync(options.repoDir).isDirectory()
            ) {
                return new LocalRepoProvider(options.repoDir)
            }
        } catch {
            // fall through
        }
    }
    if (options.params) {
        const root = resolveRepoRoot(options.params)
        if (root) {
            return new LocalRepoProvider(root)
        }
    }
    if (options.codeupClient && options.ref) {
        return new CodeupRepoProvider(options.codeupClient, options.ref)
    }
    return new NoneRepoProvider()
}

export function createLocalRepoProvider(rootPath: string): LocalRepoProvider {
    return new LocalRepoProvider(rootPath)
}

export function createCodeupRepoProvider(
    client: CodeupReadable,
    ref: string
): RepoFileProvider {
    return new CodeupRepoProvider(client, ref)
}

export function createNoneRepoProvider(): RepoFileProvider {
    return new NoneRepoProvider()
}
