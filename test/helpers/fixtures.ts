import * as fs from 'fs'
import * as fsp from 'fs/promises'
import * as os from 'os'
import * as path from 'path'

export const STEP_ROOT = path.resolve(__dirname, '../..')
export const REPO_ROOT = path.resolve(STEP_ROOT, '..')
export const FIXTURES_DIR =
    process.env.REVIEW_FIXTURES_DIR || path.join(STEP_ROOT, 'test', 'fixtures')
export const REPO_FIXTURE_DIR = path.join(FIXTURES_DIR, 'repo')
export const DIFFS_DIR = path.join(FIXTURES_DIR, 'diffs')
export const LLM_MOCKS_DIR = path.join(FIXTURES_DIR, 'mock', 'llm')
export const CODEUP_MOCKS_DIR = path.join(FIXTURES_DIR, 'mock', 'codeup')

function resolveWithin(baseDir: string, relativePath: string): string {
    const resolved = path.resolve(baseDir, relativePath)
    const normalizedBase = path.resolve(baseDir)
    if (
        resolved !== normalizedBase &&
        !resolved.startsWith(normalizedBase + path.sep)
    ) {
        throw new Error(`Path escapes fixture directory: ${relativePath}`)
    }
    return resolved
}

export function fixturePath(relativePath: string): string {
    return resolveWithin(FIXTURES_DIR, relativePath)
}

export function readFixtureText(relativePath: string): string {
    const filePath = fixturePath(relativePath)
    return fs.readFileSync(filePath, 'utf8')
}

export function readFixtureJson<T = any>(relativePath: string): T {
    return JSON.parse(readFixtureText(relativePath)) as T
}

function withJsonExtension(name: string): string {
    return name.endsWith('.json') ? name : `${name}.json`
}

function withDiffExtension(name: string): string {
    return name.endsWith('.diff') ? name : `${name}.diff`
}

export function diffFixturePath(name: string): string {
    return resolveWithin(DIFFS_DIR, withDiffExtension(name))
}

export function loadDiffFixture(name: string): string {
    return readFixtureText(path.join('diffs', withDiffExtension(name)))
}

export function llmMockPath(name: string): string {
    return resolveWithin(LLM_MOCKS_DIR, withJsonExtension(name))
}

export function loadLlmMock<T = any>(name: string): T {
    return readFixtureJson<T>(path.join('mock', 'llm', withJsonExtension(name)))
}

export function codeupMockPath(name: string): string {
    return resolveWithin(CODEUP_MOCKS_DIR, withJsonExtension(name))
}

export function loadCodeupMock<T = any>(name: string): T {
    return readFixtureJson<T>(
        path.join('mock', 'codeup', withJsonExtension(name))
    )
}

export async function listJsonMocks(dir: string): Promise<string[]> {
    const entries = await fsp.readdir(dir, {withFileTypes: true})
    return entries
        .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
        .map(entry => entry.name.replace(/\.json$/, ''))
        .sort()
}

export async function loadAllLlmMocks(): Promise<Record<string, any>> {
    const result: Record<string, any> = {}
    for (const name of await listJsonMocks(LLM_MOCKS_DIR)) {
        result[name] = loadLlmMock(name)
    }
    return result
}

export async function loadAllCodeupMocks(): Promise<Record<string, any>> {
    const result: Record<string, any> = {}
    for (const name of await listJsonMocks(CODEUP_MOCKS_DIR)) {
        result[name] = loadCodeupMock(name)
    }
    return result
}

async function copyDirectoryRecursive(
    sourceDir: string,
    targetDir: string
): Promise<void> {
    await fsp.mkdir(targetDir, {recursive: true})
    const entries = await fsp.readdir(sourceDir, {withFileTypes: true})
    for (const entry of entries) {
        const sourcePath = path.join(sourceDir, entry.name)
        const targetPath = path.join(targetDir, entry.name)
        if (entry.isDirectory()) {
            await copyDirectoryRecursive(sourcePath, targetPath)
        } else if (entry.isFile()) {
            await fsp.copyFile(sourcePath, targetPath)
        }
    }
}

export interface TempRepo {
    dir: string
    path(relativePath?: string): string
    exists(relativePath: string): Promise<boolean>
    readFile(relativePath: string): Promise<string>
    writeFile(relativePath: string, content: string): Promise<void>
    appendFile(relativePath: string, content: string): Promise<void>
    remove(relativePath: string): Promise<void>
    listFiles(): Promise<string[]>
    cleanup(): Promise<void>
}

function createTempRepoHandle(dir: string): TempRepo {
    const resolve = (relativePath = ''): string => {
        const resolved = path.resolve(dir, relativePath)
        const normalized = path.resolve(dir)
        if (
            resolved !== normalized &&
            !resolved.startsWith(normalized + path.sep)
        ) {
            throw new Error(`Path escapes temp repo: ${relativePath}`)
        }
        return resolved
    }
    return {
        dir,
        path: resolve,
        async exists(relativePath: string): Promise<boolean> {
            try {
                await fsp.access(resolve(relativePath))
                return true
            } catch {
                return false
            }
        },
        async readFile(relativePath: string): Promise<string> {
            return fsp.readFile(resolve(relativePath), 'utf8')
        },
        async writeFile(relativePath: string, content: string): Promise<void> {
            const target = resolve(relativePath)
            await fsp.mkdir(path.dirname(target), {recursive: true})
            await fsp.writeFile(target, content, 'utf8')
        },
        async appendFile(relativePath: string, content: string): Promise<void> {
            const target = resolve(relativePath)
            await fsp.mkdir(path.dirname(target), {recursive: true})
            await fsp.appendFile(target, content, 'utf8')
        },
        async remove(relativePath: string): Promise<void> {
            await fsp.rm(resolve(relativePath), {recursive: true, force: true})
        },
        async listFiles(): Promise<string[]> {
            const files: string[] = []
            const walk = async (current: string): Promise<void> => {
                const entries = await fsp.readdir(current, {
                    withFileTypes: true
                })
                for (const entry of entries) {
                    const fullPath = path.join(current, entry.name)
                    if (entry.isDirectory()) {
                        await walk(fullPath)
                    } else if (entry.isFile()) {
                        files.push(
                            path.relative(dir, fullPath).split(path.sep).join('/')
                        )
                    }
                }
            }
            await walk(dir)
            files.sort()
            return files
        },
        async cleanup(): Promise<void> {
            await fsp.rm(dir, {recursive: true, force: true})
        }
    }
}

export async function createTempDir(
    prefix = 'yunxiao-review-'
): Promise<string> {
    return fsp.mkdtemp(path.join(os.tmpdir(), prefix))
}

export interface CreateTempRepoOptions {
    prefix?: string
    sourceDir?: string
    copyFixtureRepo?: boolean
}

export async function createTempRepo(
    options: CreateTempRepoOptions = {}
): Promise<TempRepo> {
    const dir = await createTempDir(options.prefix ?? 'yunxiao-review-repo-')
    const sourceDir =
        options.sourceDir ??
        (options.copyFixtureRepo === false ? undefined : REPO_FIXTURE_DIR)
    if (sourceDir) {
        await copyDirectoryRecursive(sourceDir, dir)
    }
    return createTempRepoHandle(dir)
}

export async function createTempRepoFromDir(
    sourceDir: string,
    prefix = 'yunxiao-review-repo-'
): Promise<TempRepo> {
    return createTempRepo({sourceDir, prefix})
}

export async function writeRepoFiles(
    repo: TempRepo,
    files: Record<string, string>
): Promise<void> {
    for (const [relativePath, content] of Object.entries(files)) {
        await repo.writeFile(relativePath, content)
    }
}

export async function withTempRepo<T>(
    fn: (repo: TempRepo) => Promise<T> | T,
    options: CreateTempRepoOptions = {}
): Promise<T> {
    const repo = await createTempRepo(options)
    try {
        return await fn(repo)
    } finally {
        await repo.cleanup()
    }
}
