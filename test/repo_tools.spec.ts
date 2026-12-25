import {expect} from 'chai'
import * as fs from 'fs'
import * as path from 'path'
import {createDefaultReviewConfig} from '../src/config'
import {
    CodeupReadable,
    LocalRepoProvider,
    RepoFileProvider,
    createCodeupRepoProvider,
    createLocalRepoProvider,
    createNoneRepoProvider,
    createRepoProvider,
    resolveRepoRoot
} from '../src/repo_provider'
import {RepoTools, getRepoToolDefinitions} from '../src/repo_tools'
import type {
    ReviewConfig,
    RuleDefinition,
    RulePack,
    ToolTraceEntry
} from '../src/types'
import {
    createTempDir,
    createTempRepo,
    withTempRepo
} from './helpers/fixtures'

type ConfigOverrides = Omit<
    Partial<ReviewConfig>,
    'toolPolicy' | 'toolBudget' | 'ruleDisclosure'
> & {
    toolPolicy?: Partial<ReviewConfig['toolPolicy']>
    toolBudget?: Partial<ReviewConfig['toolBudget']>
    ruleDisclosure?: Partial<ReviewConfig['ruleDisclosure']>
}

function buildConfig(overrides: ConfigOverrides = {}): ReviewConfig {
    const {toolPolicy, toolBudget, ruleDisclosure, ...rest} = overrides
    const base = createDefaultReviewConfig()
    return {
        ...base,
        ...rest,
        toolPolicy: {...base.toolPolicy, ...(toolPolicy ?? {})},
        toolBudget: {...base.toolBudget, ...(toolBudget ?? {})},
        ruleDisclosure: {...base.ruleDisclosure, ...(ruleDisclosure ?? {})}
    }
}

const FIXTURE_ROOT_FILES = [
    '.aliyun/code/code_review.yaml',
    '.github/instructions/payment.instructions.md',
    'AGENTS.md',
    'README.md',
    'app.log',
    'docs/guide.md',
    'docs/payment-domain.md',
    'legacy/old-payment.php',
    'module-a/AGENTS.md',
    'src/Common/Utils.php',
    'src/Order/OrderService.php',
    'src/Pay/Notify.php',
    'src/Pay/Payment.php',
    'src/Pay/RefundService.php',
    'src/Pay/WithdrawService.php',
    'vendor/ignored.php',
    'vendor/keep-this.php'
]

describe('LocalRepoProvider', () => {
    it('resolves repository root from projectDir before workSpace and skips invalid candidates', async () => {
        const projectRepo = await createTempRepo({copyFixtureRepo: false})
        const workspaceRepo = await createTempRepo({copyFixtureRepo: false})
        try {
            await projectRepo.writeFile('not-a-dir.txt', 'x')
            const projectDir = path.resolve(projectRepo.dir)
            const workSpace = path.resolve(workspaceRepo.dir)

            expect(
                resolveRepoRoot({projectDir, workSpace} as any)
            ).to.equal(projectDir)
            expect(
                resolveRepoRoot({
                    projectDir: projectRepo.path('not-a-dir.txt'),
                    workSpace
                } as any)
            ).to.equal(workSpace)
            expect(
                resolveRepoRoot({
                    projectDir: path.join(projectRepo.dir, 'missing'),
                    workSpace: path.join(workspaceRepo.dir, 'missing')
                } as any)
            ).to.equal(null)
            expect(resolveRepoRoot({} as any)).to.equal(null)
        } finally {
            await projectRepo.cleanup()
            await workspaceRepo.cleanup()
        }
    })

    it('reads files and rejects traversal, absolute paths and symlink escapes', async function () {
        const repo = await createTempRepo()
        const outside = await createTempDir('yunxiao-review-outside-')
        try {
            await repo.writeFile('.git/config', '[core]\n')
            await repo.writeFile('.env', 'SECRET=1\n')
            await fs.promises.writeFile(
                path.join(outside, 'secret.txt'),
                'outside-secret'
            )
            const provider = new LocalRepoProvider(repo.dir)

            const agents = await repo.readFile('AGENTS.md')
            expect(await provider.readFile('AGENTS.md')).to.equal(agents)
            expect(await provider.readFile('missing.txt')).to.equal(null)
            expect(await provider.readFile('src')).to.equal(null)
            expect(await provider.readFile('../README.md')).to.equal(null)
            expect(await provider.readFile('src/../../README.md')).to.equal(
                null
            )
            expect(await provider.readFile('C:/Windows/win.ini')).to.equal(null)
            expect(await provider.readFile('AGENTS.md\u0000')).to.equal(null)

            expect(await provider.exists('AGENTS.md')).to.equal(true)
            expect(await provider.exists('missing.txt')).to.equal(false)
            expect(await provider.exists('../README.md')).to.equal(false)

            let linked = false
            const linkPath = repo.path('linked-outside')
            try {
                await fs.promises.symlink(
                    outside,
                    linkPath,
                    process.platform === 'win32' ? 'junction' : 'dir'
                )
                linked = true
            } catch {
                linked = false
            }
            if (!linked) {
                this.skip()
                return
            }
            expect(await provider.readFile('linked-outside/secret.txt')).to.equal(
                null
            )
            const files = await provider.listFiles()
            expect(files).to.not.include('linked-outside/secret.txt')
        } finally {
            await repo.cleanup()
            await fs.promises.rm(outside, {recursive: true, force: true})
        }
    })

    it('lists all files deterministically, excludes .git, supports glob and maxResults and caches full scans', async () => {
        await withTempRepo(async repo => {
            await repo.writeFile('.git/config', '[core]\n')
            await repo.writeFile('.env', 'SECRET=1\n')
            const provider = new LocalRepoProvider(repo.dir)

            const all = await provider.listFiles()
            expect(all).to.deep.equal([...FIXTURE_ROOT_FILES, '.env'].sort())
            expect(all).to.not.include('.git/config')

            await repo.writeFile('new-file.txt', 'new\n')
            const cached = await provider.listFiles()
            expect(cached).to.not.include('new-file.txt')
            const freshGlob = await provider.listFiles({glob: '**/*.txt'})
            expect(freshGlob).to.deep.equal(['new-file.txt'])

            const php = await provider.listFiles({glob: '**/*.php'})
            expect(php).to.deep.equal(
                [
                    'legacy/old-payment.php',
                    'src/Common/Utils.php',
                    'src/Order/OrderService.php',
                    'src/Pay/Notify.php',
                    'src/Pay/Payment.php',
                    'src/Pay/RefundService.php',
                    'src/Pay/WithdrawService.php',
                    'vendor/ignored.php',
                    'vendor/keep-this.php'
                ].sort()
            )
            expect(await provider.listFiles({glob: '**/*.php', maxResults: 2})).to.deep.equal(
                php.slice(0, 2)
            )
            expect(await provider.listFiles({maxResults: 3})).to.have.lengthOf(3)
        })
    })

    it('returns empty lists for a missing root directory', async () => {
        const missing = path.join(await createTempDir('yunxiao-missing-'), 'nope')
        const provider = new LocalRepoProvider(missing)
        expect(await provider.listFiles()).to.deep.equal([])
        expect(await provider.readFile('AGENTS.md')).to.equal(null)
    })
})

describe('CodeupRepoProvider and NoneRepoProvider', () => {
    it('reads and caches sorted files from the codeup client', async () => {
        let listCalls = 0
        const contents: Record<string, string> = {
            'README.md': 'readme',
            'src/Pay/Payment.php': 'payment'
        }
        const client: CodeupReadable = {
            async getFileContent(filePath: string): Promise<string | null> {
                if (filePath === 'boom.txt') {
                    throw new Error('codeup failure')
                }
                return contents[filePath] ?? null
            },
            async listRepositoryFiles(ref: string): Promise<string[]> {
                listCalls++
                expect(ref).to.equal('main')
                return [
                    'src/Pay/Payment.php',
                    '',
                    'README.md',
                    'src/Pay/RefundService.php'
                ]
            }
        }
        const provider = createCodeupRepoProvider(client, 'main')
        expect(provider.kind).to.equal('codeup')
        expect(provider.rootPath).to.equal(undefined)
        expect(await provider.readFile('README.md')).to.equal('readme')
        expect(await provider.readFile('boom.txt')).to.equal(null)
        expect(await provider.exists('src/Pay/Payment.php')).to.equal(true)
        expect(await provider.exists('absent.txt')).to.equal(false)

        const files = await provider.listFiles()
        expect(files).to.deep.equal([
            'README.md',
            'src/Pay/Payment.php',
            'src/Pay/RefundService.php'
        ])
        expect(listCalls).to.equal(1)
        expect(await provider.listFiles({maxResults: 2})).to.deep.equal(
            files.slice(0, 2)
        )
        expect(listCalls).to.equal(1)
    })

    it('returns empty file list when codeup listing fails', async () => {
        const provider = createCodeupRepoProvider(
            {
                async getFileContent() {
                    return null
                },
                async listRepositoryFiles() {
                    throw new Error('list failed')
                }
            },
            'main'
        )
        expect(await provider.listFiles()).to.deep.equal([])
    })

    it('creates providers with explicit fallback order', async () => {
        const repo = await createTempRepo({copyFixtureRepo: false})
        try {
            const localFromDir = createRepoProvider({repoDir: repo.dir})
            expect(localFromDir.kind).to.equal('local')
            expect((localFromDir as LocalRepoProvider).rootPath).to.equal(
                path.resolve(repo.dir)
            )
            const localFromParams = createRepoProvider({
                repoDir: path.join(repo.dir, 'missing'),
                params: {projectDir: repo.dir} as any
            })
            expect(localFromParams.kind).to.equal('local')

            expect(
                createRepoProvider({
                    repoDir: path.join(repo.dir, 'missing')
                }).kind
            ).to.equal('none')
            expect(createRepoProvider({}).kind).to.equal('none')

            const client: CodeupReadable = {
                async getFileContent() {
                    return 'x'
                },
                async listRepositoryFiles() {
                    return []
                }
            }
            expect(
                createRepoProvider({codeupClient: client, ref: 'main'}).kind
            ).to.equal('codeup')
            expect(createRepoProvider({codeupClient: client}).kind).to.equal(
                'none'
            )
            expect(
                createRepoProvider({
                    params: {projectDir: repo.dir} as any,
                    codeupClient: client,
                    ref: 'main'
                }).kind
            ).to.equal('local')
            expect(createLocalRepoProvider(repo.dir)).to.be.instanceOf(
                LocalRepoProvider
            )
        } finally {
            await repo.cleanup()
        }
    })

    it('none provider degrades gracefully', async () => {
        const provider = createNoneRepoProvider()
        expect(provider.kind).to.equal('none')
        expect(provider.rootPath).to.equal(undefined)
        expect(await provider.readFile('anything')).to.equal(null)
        expect(await provider.exists('anything')).to.equal(false)
        expect(await provider.listFiles()).to.deep.equal([])
    })
})

describe('RepoTools policy and path isolation', () => {
    it('denies .git segments and default denyPaths', () => {
        const tools = new RepoTools({
            provider: createNoneRepoProvider(),
            config: buildConfig(),
            now: () => 0
        })
        expect(tools.isDenied('.git/config')).to.equal(true)
        expect(tools.isDenied('src/.git/HEAD')).to.equal(true)
        expect(tools.isDenied('.git')).to.equal(true)
        expect(tools.isDenied('.env')).to.equal(true)
        expect(tools.isDenied('config/.env')).to.equal(true)
        expect(tools.isDenied('.env.local')).to.equal(true)
        expect(tools.isDenied('certs/server.pem')).to.equal(true)
        expect(tools.isDenied('keys/private.key')).to.equal(true)
        expect(tools.isDenied('deploy/id_rsa')).to.equal(true)
        expect(tools.isDenied('.npmrc')).to.equal(true)
        expect(tools.isDenied('src/Pay/Payment.php')).to.equal(false)
        expect(tools.isDenied('.gitignore')).to.equal(false)
        expect(tools.isDenied('')).to.equal(false)
    })

    it('supports custom denyPaths', () => {
        const tools = new RepoTools({
            provider: createNoneRepoProvider(),
            config: buildConfig({
                toolPolicy: {denyPaths: ['docs/private/**']}
            }),
            now: () => 0
        })
        expect(tools.isDenied('docs/private/a.md')).to.equal(true)
        expect(tools.isDenied('docs/public/a.md')).to.equal(false)
    })

    it('denies read access to sensitive paths, binaries, traversal and disabled reads', async () => {
        await withTempRepo(async repo => {
            await repo.writeFile('.env', 'SECRET=inside\n')
            await repo.writeFile('.git/config', '[core]\n')
            await repo.writeFile('assets/logo.png', 'not really png')
            await repo.writeFile('blob.txt', 'abc\u0000def')
            const provider = createLocalRepoProvider(repo.dir)
            const tools = new RepoTools({
                provider,
                config: buildConfig(),
                now: () => 0
            })

            const env = await tools.execute('read', {path: '.env'})
            expect(env.content).to.include('工具调用被拒绝')
            expect(env.trace.status).to.equal('denied')
            expect(env.trace.error).to.equal('path denied: .env')

            const git = await tools.execute('read', {path: '.git/config'})
            expect(git.trace.status).to.equal('denied')
            expect(git.trace.error).to.equal('path denied: .git/config')

            const png = await tools.execute('read', {path: 'assets/logo.png'})
            expect(png.trace.status).to.equal('denied')
            expect(png.trace.error).to.equal(
                'binary file denied: assets/logo.png'
            )

            const binaryContent = await tools.execute('read', {
                path: 'blob.txt'
            })
            expect(binaryContent.trace.status).to.equal('denied')
            expect(binaryContent.trace.error).to.equal(
                'binary content denied: blob.txt'
            )

            const traversal = await tools.execute('read', {
                path: '../outside.txt'
            })
            expect(traversal.trace.status).to.equal('denied')
            expect(traversal.trace.error).to.equal(
                'path escapes repository root'
            )

            const absolute = await tools.execute('read', {
                path: 'C:/Windows/win.ini'
            })
            expect(absolute.trace.status).to.equal('denied')
            expect(absolute.trace.error).to.equal(
                'path escapes repository root'
            )

            const missing = await tools.execute('read', {
                path: 'no/such.txt'
            })
            expect(missing.content).to.equal(
                '文件不存在或无法读取: no/such.txt'
            )
            expect(missing.trace.status).to.equal('error')
            expect(missing.trace.error).to.equal('file_not_found')

            const disabled = new RepoTools({
                provider,
                config: buildConfig({
                    toolPolicy: {allowRead: false}
                }),
                now: () => 0
            })
            const disabledResult = await disabled.execute('read', {
                path: 'docs/guide.md'
            })
            expect(disabledResult.trace.status).to.equal('denied')
            expect(disabledResult.trace.error).to.equal('read tool disabled')
        })
    })

    it('reads line ranges, numbers lines and records trace metadata', async () => {
        await withTempRepo(async repo => {
            const provider = createLocalRepoProvider(repo.dir)
            let now = 0
            const sharedTrace: ToolTraceEntry[] = []
            const tools = new RepoTools({
                provider,
                config: buildConfig(),
                toolTrace: sharedTrace,
                now: () => {
                    now += 5
                    return now
                }
            })
            const result = await tools.execute('read', {
                path: './src\\Pay\\Payment.php',
                startLine: 3,
                endLine: 5
            })
            expect(result.content.split('\n')).to.have.lengthOf(3)
            expect(result.content.startsWith('3: ')).to.equal(true)
            expect(result.trace.tool).to.equal('read')
            expect(result.trace.status).to.equal('ok')
            expect(result.trace.resultCount).to.equal(3)
            expect(result.trace.durationMs).to.equal(5)
            expect(result.trace.bytes).to.equal(
                Buffer.byteLength(result.content, 'utf8')
            )
            expect(result.trace.argsSummary.path).to.equal(
                './src\\Pay\\Payment.php'
            )
            expect(result.trace.argsSummary.startLine).to.equal(3)
            expect(result.trace.argsSummary.endLine).to.equal(5)
            expect(result.trace.error).to.equal(undefined)
            expect(sharedTrace).to.have.lengthOf(1)
            expect(tools.getTrace()).to.equal(sharedTrace)
            expect(tools.getContext()).to.deep.equal({
                budgetExhausted: false,
                calls: 1,
                readBytes: result.trace.bytes,
                loadedOnDemandRuleIds: []
            })
        })
    })

    it('truncates read output at maxFileBytes while keeping ok status', async () => {
        await withTempRepo(async repo => {
            const provider = createLocalRepoProvider(repo.dir)
            const tools = new RepoTools({
                provider,
                config: buildConfig({
                    toolPolicy: {maxFileBytes: 30}
                }),
                now: () => 0
            })
            const result = await tools.execute('read', {
                path: 'src/Pay/Payment.php'
            })
            expect(result.content.endsWith('\n...[已截断]')).to.equal(true)
            expect(result.trace.status).to.equal('ok')
            const prefix = result.content.slice(
                0,
                result.content.length - '\n...[已截断]'.length
            )
            expect(Buffer.byteLength(prefix, 'utf8')).to.equal(30)
        })
    })

    it('enforces read byte budget and marks budget_exhausted', async () => {
        await withTempRepo(async repo => {
            const provider = createLocalRepoProvider(repo.dir)
            const tools = new RepoTools({
                provider,
                config: buildConfig({
                    toolBudget: {maxReadBytes: 20}
                }),
                now: () => 0
            })
            const first = await tools.execute('read', {
                path: 'src/Pay/Payment.php'
            })
            expect(first.content.endsWith('\n...[读取字节预算耗尽]')).to.equal(
                true
            )
            expect(first.trace.status).to.equal('budget_exhausted')
            expect(first.trace.error).to.equal('maxReadBytes exceeded')
            expect(tools.getContext().budgetExhausted).to.equal(true)
            expect(tools.getContext().readBytes).to.equal(20)

            const second = await tools.execute('read', {
                path: 'docs/guide.md'
            })
            expect(second.content).to.equal(
                '读取字节预算已耗尽，请基于已有上下文给出不确定说明。'
            )
            expect(second.trace.status).to.equal('budget_exhausted')
            expect(tools.getContext().readBytes).to.equal(20)
            expect(tools.getContext().calls).to.equal(2)
        })
    })

    it('enforces the call budget and reports budget_exhausted trace entries', async () => {
        await withTempRepo(async repo => {
            const provider = createLocalRepoProvider(repo.dir)
            const tools = new RepoTools({
                provider,
                config: buildConfig({
                    toolBudget: {maxCalls: 1}
                }),
                now: () => 0
            })
            const first = await tools.execute('read', {path: 'docs/guide.md'})
            expect(first.trace.status).to.equal('ok')
            const second = await tools.execute('glob', {pattern: '**/*.md'})
            expect(second.content).to.equal(
                '工具调用预算已耗尽，停止继续调用工具，请基于已有上下文给出不确定说明。'
            )
            expect(second.trace.status).to.equal('budget_exhausted')
            expect(second.trace.error).to.equal('maxCalls exceeded')
            expect(second.trace.resultCount).to.equal(0)
            expect(tools.getContext().calls).to.equal(1)
            expect(tools.getContext().budgetExhausted).to.equal(true)
            expect(tools.getTrace()).to.have.lengthOf(2)

            const zeroBudget = new RepoTools({
                provider,
                config: buildConfig({
                    toolBudget: {maxCalls: 0}
                }),
                now: () => 0
            })
            const blocked = await zeroBudget.execute('read', {
                path: 'docs/guide.md'
            })
            expect(blocked.trace.status).to.equal('budget_exhausted')
            expect(zeroBudget.getContext().calls).to.equal(0)
        })
    })

    it('records unknown tool calls as errors without throwing', async () => {
        const tools = new RepoTools({
            provider: createNoneRepoProvider(),
            config: buildConfig(),
            now: () => 0
        })
        const result = await tools.execute('not_a_tool', {path: 'x'})
        expect(result.content).to.equal('未知工具: not_a_tool')
        expect(result.trace.status).to.equal('error')
        expect(result.trace.error).to.equal('unknown_tool')
        expect(result.trace.tool).to.equal('read')
    })
})

describe('RepoTools glob', () => {
    it('glob matches, filters ignored and denied files, and records traces', async () => {
        await withTempRepo(async repo => {
            await repo.writeFile('.env', 'SECRET=1\n')
            await repo.writeFile('.git/config', '[core]\n')
            const provider = createLocalRepoProvider(repo.dir)
            const tools = new RepoTools({
                provider,
                config: buildConfig(),
                now: () => 0
            })

            const php = await tools.execute('glob', {pattern: '**/*.php'})
            expect(php.content.split('\n')).to.deep.equal([
                'legacy/old-payment.php',
                'src/Common/Utils.php',
                'src/Order/OrderService.php',
                'src/Pay/Notify.php',
                'src/Pay/Payment.php',
                'src/Pay/RefundService.php',
                'src/Pay/WithdrawService.php'
            ])
            expect(php.trace.tool).to.equal('glob')
            expect(php.trace.status).to.equal('ok')
            expect(php.trace.resultCount).to.equal(7)
            expect(php.trace.argsSummary.pattern).to.equal('**/*.php')

            const scoped = await tools.execute('glob', {
                path: 'src/Pay',
                pattern: '*.php'
            })
            expect(scoped.content.split('\n')).to.deep.equal([
                'src/Pay/Notify.php',
                'src/Pay/Payment.php',
                'src/Pay/RefundService.php',
                'src/Pay/WithdrawService.php'
            ])
            expect(scoped.trace.argsSummary.path).to.equal('src/Pay')
            expect(scoped.trace.argsSummary.pattern).to.equal(
                'src/Pay/*.php'
            )

            const all = await tools.execute('glob', {pattern: '**/*'})
            expect(all.content).to.not.include('.env')
            expect(all.content).to.not.include('.git/config')
            expect(all.content).to.not.include('vendor/ignored.php')

            const none = await tools.execute('glob', {
                pattern: '**/*.nomatch'
            })
            expect(none.content).to.equal('未匹配到文件')
            expect(none.trace.status).to.equal('ok')
            expect(none.trace.resultCount).to.equal(0)
        })
    })

    it('glob truncates at maxGlobResults and rejects invalid arguments', async () => {
        await withTempRepo(async repo => {
            const provider = createLocalRepoProvider(repo.dir)
            const truncatedTools = new RepoTools({
                provider,
                config: buildConfig({
                    toolBudget: {maxGlobResults: 3}
                }),
                now: () => 0
            })
            const truncated = await truncatedTools.execute('glob', {
                pattern: '**/*'
            })
            expect(truncated.content.split('\n')).to.have.lengthOf(3)
            expect(truncated.trace.status).to.equal('truncated')
            expect(truncated.trace.error).to.equal('maxGlobResults exceeded')

            const tools = new RepoTools({
                provider,
                config: buildConfig(),
                now: () => 0
            })
            const invalid = await tools.execute('glob', {pattern: '  '})
            expect(invalid.content).to.equal('glob 需要非空 pattern 参数')
            expect(invalid.trace.status).to.equal('error')
            expect(invalid.trace.error).to.equal('invalid_pattern')

            const traversal = await tools.execute('glob', {
                path: '../x',
                pattern: '*.md'
            })
            expect(traversal.trace.status).to.equal('denied')
            expect(traversal.trace.error).to.equal(
                'path escapes repository root'
            )

            const denied = await tools.execute('glob', {
                path: '.git',
                pattern: '**/*'
            })
            expect(denied.trace.status).to.equal('denied')
            expect(denied.trace.error).to.equal('path denied: .git')

            const disabled = new RepoTools({
                provider,
                config: buildConfig({
                    toolPolicy: {allowGlob: false}
                }),
                now: () => 0
            })
            const disabledResult = await disabled.execute('glob', {
                pattern: '**/*'
            })
            expect(disabledResult.trace.status).to.equal('denied')
            expect(disabledResult.trace.error).to.equal('glob tool disabled')

            const failingProvider: RepoFileProvider = {
                kind: 'none',
                readFile: async () => null,
                exists: async () => false,
                listFiles: async () => {
                    throw new Error('boom')
                }
            }
            const failing = new RepoTools({
                provider: failingProvider,
                config: buildConfig(),
                now: () => 0
            })
            const failed = await failing.execute('glob', {
                pattern: '**/*'
            })
            expect(failed.content).to.equal('glob 失败: boom')
            expect(failed.trace.status).to.equal('error')
            expect(failed.trace.error).to.equal('glob_error')
        })
    })
})

describe('RepoTools grep', () => {
    it('greps case-insensitively, honors pathGlobs and filters ignored/denied/binary files', async () => {
        const repo = await createTempRepo({copyFixtureRepo: false})
        try {
            await repo.writeFile('docs/guide.md', 'payment guide\nPAY again\n')
            await repo.writeFile('src/Order/OrderService.php', 'first\npay status\n')
            await repo.writeFile('src/Pay/Notify.php', 'header\nPAY notify handler\n')
            await repo.writeFile('vendor/ignored.php', 'PAY ignored\n')
            await repo.writeFile('.env', 'PAY secret\n')
            await repo.writeFile('binary.txt', 'PAY\u0000secret\n')
            const provider = createLocalRepoProvider(repo.dir)
            const tools = new RepoTools({
                provider,
                config: buildConfig(),
                now: () => 0
            })

            const result = await tools.execute('grep', {pattern: 'pay'})
            expect(result.content.split('\n')).to.deep.equal([
                'docs/guide.md:1:payment guide',
                'docs/guide.md:2:PAY again',
                'src/Order/OrderService.php:2:pay status',
                'src/Pay/Notify.php:2:PAY notify handler'
            ])
            expect(result.trace.tool).to.equal('grep')
            expect(result.trace.status).to.equal('ok')
            expect(result.trace.resultCount).to.equal(4)
            expect(result.trace.argsSummary.pattern).to.equal('pay')

            const scoped = await tools.execute('grep', {
                pattern: 'pay',
                pathGlobs: ['src/**/*.php']
            })
            expect(scoped.content.split('\n')).to.deep.equal([
                'src/Order/OrderService.php:2:pay status',
                'src/Pay/Notify.php:2:PAY notify handler'
            ])
            expect(scoped.trace.resultCount).to.equal(2)

            const none = await tools.execute('grep', {pattern: 'zzz-no-match'})
            expect(none.content).to.equal('未匹配到内容')
            expect(none.trace.status).to.equal('ok')
            expect(none.trace.resultCount).to.equal(0)
        } finally {
            await repo.cleanup()
        }
    })

    it('handles contextLines around matches correctly', async () => {
        const repo = await createTempRepo({copyFixtureRepo: false})
        try {
            await repo.writeFile(
                'src/Order/OrderService.php',
                'first\nPAY status ok\nthird'
            )
            const provider = createLocalRepoProvider(repo.dir)
            const tools = new RepoTools({
                provider,
                config: buildConfig(),
                now: () => 0
            })
            const result = await tools.execute('grep', {
                pattern: 'pay status',
                contextLines: 5
            })
            expect(result.content.split('\n')).to.deep.equal([
                'src/Order/OrderService.php:1:first',
                'src/Order/OrderService.php:2:PAY status ok',
                'src/Order/OrderService.php:3:third'
            ])
            expect(result.trace.resultCount).to.equal(1)
        } finally {
            await repo.cleanup()
        }
    })

    it('validates pattern, rejects invalid regex and disabled grep', async () => {
        const provider = createNoneRepoProvider()
        const tools = new RepoTools({
            provider,
            config: buildConfig(),
            now: () => 0
        })
        const empty = await tools.execute('grep', {pattern: ''})
        expect(empty.content).to.equal('grep 需要非空 pattern 参数')
        expect(empty.trace.status).to.equal('error')
        expect(empty.trace.error).to.equal('invalid_pattern')

        const invalidRegex = await tools.execute('grep', {pattern: '['})
        expect(invalidRegex.content).to.include('非法正则表达式:')
        expect(invalidRegex.trace.status).to.equal('error')
        expect(invalidRegex.trace.error).to.equal('invalid_regex')

        const disabled = new RepoTools({
            provider,
            config: buildConfig({
                toolPolicy: {allowGrep: false}
            }),
            now: () => 0
        })
        const disabledResult = await disabled.execute('grep', {
            pattern: 'x'
        })
        expect(disabledResult.trace.status).to.equal('denied')
        expect(disabledResult.trace.error).to.equal('grep tool disabled')
    })

    it('enforces maxGrepResults and read byte budgets', async () => {
        const repo = await createTempRepo({copyFixtureRepo: false})
        try {
            await repo.writeFile('a.txt', `${'x'.repeat(100)}`)
            await repo.writeFile('b.txt', `${'y'.repeat(100)}`)
            await repo.writeFile('c.txt', 'PAY one\nPAY two\nPAY three\n')
            const provider = createLocalRepoProvider(repo.dir)

            const truncatedTools = new RepoTools({
                provider,
                config: buildConfig({
                    toolBudget: {maxGrepResults: 1}
                }),
                now: () => 0
            })
            const truncated = await truncatedTools.execute('grep', {
                pattern: 'PAY'
            })
            expect(truncated.content).to.equal('c.txt:1:PAY one')
            expect(truncated.trace.status).to.equal('truncated')
            expect(truncated.trace.error).to.equal('maxGrepResults exceeded')
            expect(truncated.trace.resultCount).to.equal(1)

            const budgetTools = new RepoTools({
                provider,
                config: buildConfig({
                    toolBudget: {maxReadBytes: 150}
                }),
                now: () => 0
            })
            const budget = await budgetTools.execute('grep', {
                pattern: 'zzz'
            })
            expect(budget.content).to.include(
                '[读取预算耗尽，文件 b.txt 未完整搜索]'
            )
            expect(budget.trace.status).to.equal('budget_exhausted')
            expect(budget.trace.error).to.equal('maxReadBytes exceeded')
            expect(budget.trace.resultCount).to.equal(0)
            expect(budgetTools.getContext().budgetExhausted).to.equal(true)
            expect(budgetTools.getContext().readBytes).to.equal(150)
        } finally {
            await repo.cleanup()
        }
    })
})

describe('RepoTools list', () => {
    it('lists direct children, supports path prefix, skips denied entries and sorts', async () => {
        await withTempRepo(
            async repo => {
                await repo.writeFile('a.txt', 'a')
                await repo.writeFile('dir/b.txt', 'b')
                await repo.writeFile('dir/sub/c.txt', 'c')
                await repo.writeFile('z.md', 'z')
                await repo.writeFile('.env', 'secret')
                await repo.writeFile('.git/config', '[core]')
                const provider = createLocalRepoProvider(repo.dir)
                const tools = new RepoTools({
                    provider,
                    config: buildConfig({
                        toolPolicy: {allowList: true}
                    }),
                    now: () => 0
                })
                const root = await tools.execute('list', {})
                expect(root.content.split('\n')).to.deep.equal([
                    'a.txt',
                    'dir/',
                    'z.md'
                ])
                expect(root.trace.tool).to.equal('list')
                expect(root.trace.status).to.equal('ok')
                expect(root.trace.resultCount).to.equal(3)

                const dir = await tools.execute('list', {path: 'dir'})
                expect(dir.content.split('\n')).to.deep.equal([
                    'b.txt',
                    'sub/'
                ])
                expect(dir.trace.argsSummary.path).to.equal('dir')

                const none = await tools.execute('list', {
                    path: 'dir/sub/empty'
                })
                expect(none.content).to.equal('目录为空')
                expect(none.trace.status).to.equal('ok')
                expect(none.trace.resultCount).to.equal(0)
            },
            {copyFixtureRepo: false}
        )
    })

    it('denies traversal, .git and disabled list, and truncates over 200 entries', async () => {
        const manyProvider: RepoFileProvider = {
            kind: 'none',
            readFile: async () => null,
            exists: async () => false,
            listFiles: async () =>
                Array.from(
                    {length: 205},
                    (_, index) => `f${String(index).padStart(3, '0')}.txt`
                )
        }
        const tools = new RepoTools({
            provider: manyProvider,
            config: buildConfig({
                toolPolicy: {allowList: true}
            }),
            now: () => 0
        })
        const truncated = await tools.execute('list', {})
        expect(truncated.content.split('\n')).to.have.lengthOf(200)
        expect(truncated.trace.status).to.equal('truncated')
        expect(truncated.trace.error).to.equal('maxListResults exceeded')
        expect(truncated.trace.resultCount).to.equal(200)

        const traversal = await tools.execute('list', {path: '../x'})
        expect(traversal.trace.status).to.equal('denied')
        expect(traversal.trace.error).to.equal('path escapes repository root')

        const git = await tools.execute('list', {path: '.git'})
        expect(git.trace.status).to.equal('denied')
        expect(git.trace.error).to.equal('path denied: .git')

        const disabled = new RepoTools({
            provider: manyProvider,
            config: buildConfig(),
            now: () => 0
        })
        const disabledResult = await disabled.execute('list', {})
        expect(disabledResult.trace.status).to.equal('denied')
        expect(disabledResult.trace.error).to.equal('list tool disabled')
    })
})

describe('RepoTools load_rules', () => {
    function buildRulePack(): RulePack {
        const rules: RuleDefinition[] = [
            {
                ruleId: 'PAY-001',
                specClause: '1.1',
                defaultRisk: 'high',
                title: 'No float money',
                ruleText: 'Use integer cents for all money amounts.',
                why: 'Floating point loses precision.',
                checks: ['Check for float comparisons'],
                antiPatterns: ['float $amount'],
                suggestions: ['Use integer cents'],
                promptGroup: 'money'
            },
            {
                ruleId: 'PAY-002',
                specClause: '1.2',
                defaultRisk: 'medium',
                title: 'Idempotent notify',
                ruleText: 'Payment notifications must be idempotent.',
                why: 'Duplicate callbacks are common.'
            },
            {
                ruleId: 'PAY-003',
                specClause: '1.3',
                defaultRisk: 'low',
                title: 'Refund order',
                ruleText: 'Revoke benefits before channel refund.',
                why: 'Avoid benefit leakage.'
            }
        ]
        return {
            id: 'payment',
            version: '1.0.0',
            displayName: 'Payment',
            description: 'Payment rules',
            specRef: {
                document: 'spec.md',
                version: '1.0',
                sha256: 'abc'
            },
            severityScale: ['high', 'medium', 'low', 'info'],
            outputContract: 'review-finding/v1',
            triggers: {pathGlobs: [], contentKeywords: []},
            promptTemplate: 'template',
            rulesFile: 'rules.yaml',
            rules
        }
    }

    it('loads requested rules on demand, skips selected and already-loaded rules and reports unknown ids', async () => {
        const tools = new RepoTools({
            provider: createNoneRepoProvider(),
            config: buildConfig(),
            rulePack: buildRulePack(),
            selectedRuleIds: ['PAY-001'],
            now: () => 0
        })

        const first = await tools.execute('load_rules', {
            ruleIds: ['PAY-001', 'PAY-002', 'NOPE']
        })
        expect(first.trace.tool).to.equal('load_rules')
        expect(first.trace.status).to.equal('ok')
        expect(first.trace.resultCount).to.equal(1)
        expect(first.trace.argsSummary.ruleIds).to.deep.equal([
            'PAY-001',
            'PAY-002',
            'NOPE'
        ])
        expect(first.content).to.include('### PAY-002 Idempotent notify')
        expect(first.content).not.to.include('### PAY-001')
        expect(first.content).to.include(
            'Payment notifications must be idempotent.'
        )
        expect(first.content).to.include(
            '未找到或不允许加载的规则 ID: NOPE'
        )
        expect(tools.getContext().loadedOnDemandRuleIds).to.deep.equal([
            'PAY-002'
        ])

        const detailed = await tools.execute('load_rules', {
            ruleIds: ['PAY-003']
        })
        expect(detailed.content).to.include('### PAY-003 Refund order')
        expect(detailed.content).to.include(
            'Revoke benefits before channel refund.'
        )
        expect(detailed.content).to.include('##')
        expect(tools.getContext().loadedOnDemandRuleIds).to.deep.equal([
            'PAY-002',
            'PAY-003'
        ])

        const repeat = await tools.execute('load_rules', {
            ruleIds: ['PAY-002', 'PAY-003']
        })
        expect(repeat.content).to.equal('请求的规则均已加载或无需重复加载。')
        expect(repeat.trace.resultCount).to.equal(0)

        const empty = await tools.execute('load_rules', {})
        expect(empty.content).to.equal('请求的规则均已加载或无需重复加载。')
    })

    it('renders full rule details including checks, antiPatterns and suggestions', async () => {
        const tools = new RepoTools({
            provider: createNoneRepoProvider(),
            config: buildConfig(),
            rulePack: buildRulePack(),
            now: () => 0
        })
        const result = await tools.execute('load_rules', {
            ruleIds: ['PAY-001']
        })
        expect(result.content).to.include('### PAY-001 No float money')
        expect(result.content).to.include('- ruleId: `PAY-001`')
        expect(result.content).to.include('- defaultRisk: `high`')
        expect(result.content).to.include('- specClause: `1.1`')
        expect(result.content).to.include('规则正文')
        expect(result.content).to.include('Use integer cents for all money amounts.')
        expect(result.content).to.include('Check for float comparisons')
        expect(result.content).to.include('float $amount')
        expect(result.content).to.include('Use integer cents')
        expect(result.content).to.include('promptGroup')
    })

    it('handles disabled tool, missing rulePack and byte budget exhaustion', async () => {
        const disabled = new RepoTools({
            provider: createNoneRepoProvider(),
            config: buildConfig({
                ruleDisclosure: {enableLoadRulesTool: false}
            }),
            rulePack: buildRulePack(),
            now: () => 0
        })
        const disabledResult = await disabled.execute('load_rules', {
            ruleIds: ['PAY-002']
        })
        expect(disabledResult.trace.status).to.equal('denied')
        expect(disabledResult.trace.error).to.equal(
            'load_rules tool disabled'
        )

        const noPack = new RepoTools({
            provider: createNoneRepoProvider(),
            config: buildConfig(),
            now: () => 0
        })
        const noPackResult = await noPack.execute('load_rules', {
            ruleIds: ['PAY-002']
        })
        expect(noPackResult.content).to.equal('当前没有可加载的规则包')
        expect(noPackResult.trace.status).to.equal('error')
        expect(noPackResult.trace.error).to.equal('no_rule_pack')

        const budgeted = new RepoTools({
            provider: createNoneRepoProvider(),
            config: buildConfig({
                toolBudget: {maxReadBytes: 10}
            }),
            rulePack: buildRulePack(),
            now: () => 0
        })
        const budget = await budgeted.execute('load_rules', {
            ruleIds: ['PAY-002']
        })
        expect(budget.content.endsWith('\n...[读取字节预算耗尽]')).to.equal(
            true
        )
        expect(budget.trace.status).to.equal('budget_exhausted')
        expect(budget.trace.error).to.equal('maxReadBytes exceeded')
        expect(budgeted.getContext().budgetExhausted).to.equal(true)
        expect(budgeted.getContext().readBytes).to.equal(10)
        expect(budgeted.getContext().loadedOnDemandRuleIds).to.deep.equal([
            'PAY-002'
        ])
    })
})

describe('RepoTools graceful degradation without provider', () => {
    it('returns degraded results instead of throwing for none provider', async () => {
        const tools = new RepoTools({
            provider: createNoneRepoProvider(),
            config: buildConfig({
                toolPolicy: {allowList: true}
            }),
            now: () => 0
        })
        const read = await tools.execute('read', {path: 'AGENTS.md'})
        expect(read.content).to.equal('文件不存在或无法读取: AGENTS.md')
        expect(read.trace.status).to.equal('error')

        const glob = await tools.execute('glob', {pattern: '**/*'})
        expect(glob.content).to.equal('未匹配到文件')
        expect(glob.trace.status).to.equal('ok')

        const grep = await tools.execute('grep', {pattern: 'pay'})
        expect(grep.content).to.equal('未匹配到内容')
        expect(grep.trace.status).to.equal('ok')

        const list = await tools.execute('list', {})
        expect(list.content).to.equal('目录为空')
        expect(list.trace.status).to.equal('ok')
        expect(tools.getTrace()).to.have.lengthOf(4)
    })
})

describe('getRepoToolDefinitions', () => {
    it('includes default tools and conditionally includes list and load_rules', () => {
        const defaultDefs = getRepoToolDefinitions()
        expect(
            defaultDefs.map(def => (def.function as any).name)
        ).to.deep.equal(['read', 'glob', 'grep'])

        const allDefs = getRepoToolDefinitions({
            allowRead: true,
            allowGlob: true,
            allowGrep: true,
            allowList: true,
            enableLoadRulesTool: true
        })
        expect(
            allDefs.map(def => (def.function as any).name)
        ).to.deep.equal(['read', 'glob', 'grep', 'list', 'load_rules'])
        const readDef = allDefs[0].function as any
        expect(readDef.parameters.required).to.deep.equal(['path'])
        const listDef = allDefs[3].function as any
        expect(listDef.parameters.properties).to.have.property('path')
        const loadRulesDef = allDefs[4].function as any
        expect(loadRulesDef.parameters.required).to.deep.equal(['ruleIds'])

        const restricted = getRepoToolDefinitions({
            allowRead: false,
            allowGlob: false,
            allowGrep: false
        })
        expect(restricted).to.deep.equal([])
    })
})
