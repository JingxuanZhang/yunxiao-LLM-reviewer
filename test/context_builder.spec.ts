import {expect} from 'chai'
import {createDefaultReviewConfig} from '../src/config'
import {
    buildFileContextText,
    buildRepoOverview,
    createContextSummary,
    determineContextModeUsed,
    renderConfigSummary,
    renderRepoOverview,
    summarizeToolTrace,
    truncateBytes
} from '../src/context_builder'
import {
    createLocalRepoProvider,
    createNoneRepoProvider
} from '../src/repo_provider'
import type {ReviewConfig, ToolTraceEntry} from '../src/types'
import {withTempRepo} from './helpers/fixtures'

const FIXTURE_FILES = [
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

const FIXTURE_TOP_LEVEL = [
    '.aliyun/',
    '.github/',
    'AGENTS.md',
    'README.md',
    'app.log',
    'docs/',
    'legacy/',
    'module-a/',
    'src/',
    'vendor/'
]

function makeTrace(
    overrides: Partial<ToolTraceEntry> = {}
): ToolTraceEntry {
    return {
        tool: 'read',
        argsSummary: {},
        resultCount: 1,
        bytes: 0,
        durationMs: 0,
        status: 'ok',
        ...overrides
    }
}

describe('context_builder truncateBytes', () => {
    it('returns empty for empty input and keeps short text unchanged', () => {
        expect(truncateBytes('', 10)).to.equal('')
        expect(truncateBytes('hello', 10)).to.equal('hello')
        expect(truncateBytes('hello', 5)).to.equal('hello')
    })

    it('truncates at the byte boundary and appends a marker', () => {
        expect(truncateBytes('abcdefghij', 4)).to.equal(
            'abcd\n...[已截断]'
        )
        const unicode = '你好世界'
        const truncated = truncateBytes(unicode, 4)
        expect(truncated.endsWith('\n...[已截断]')).to.equal(true)
        expect(truncated).to.not.equal(unicode)
    })
})

describe('buildRepoOverview', () => {
    it('summarizes fixture repo deterministically', async () => {
        await withTempRepo(async repo => {
            const provider = createLocalRepoProvider(repo.dir)
            const overview = await buildRepoOverview(provider)
            expect(overview.rootPath).to.equal(provider.rootPath)
            expect(overview.fileCount).to.equal(FIXTURE_FILES.length)
            expect(overview.topLevel).to.deep.equal(FIXTURE_TOP_LEVEL)
            expect(overview.truncated).to.equal(false)
            const lines = overview.treeSummary.split('\n')
            expect(lines).to.have.lengthOf(FIXTURE_FILES.length + 1)
            expect(lines[0]).to.equal(
                `顶层：${FIXTURE_TOP_LEVEL.join(', ')}`
            )
            expect(overview.treeSummary).to.include('- README.md')
            expect(overview.treeSummary).to.include('  - code_review.yaml')
            expect(overview.treeSummary).to.include('  - Notify.php')
        })
    })

    it('sets top-level directories with trailing slash and files without', async () => {
        await withTempRepo(
            async repo => {
                await repo.writeFile('root.txt', 'r')
                await repo.writeFile('pkg/file.ts', 'x')
                const provider = createLocalRepoProvider(repo.dir)
                const overview = await buildRepoOverview(provider)
                expect(overview.topLevel).to.deep.equal(['pkg/', 'root.txt'])
                expect(overview.treeSummary.split('\n')[0]).to.equal(
                    '顶层：pkg/, root.txt'
                )
            },
            {copyFixtureRepo: false}
        )
    })

    it('truncates when maxEntries is exceeded', async () => {
        await withTempRepo(async repo => {
            const provider = createLocalRepoProvider(repo.dir)
            const overview = await buildRepoOverview(provider, {
                maxEntries: 3
            })
            expect(overview.fileCount).to.equal(FIXTURE_FILES.length)
            expect(overview.truncated).to.equal(true)
            expect(overview.treeSummary.split('\n')).to.have.lengthOf(4)
            expect(overview.treeSummary).to.include('- code_review.yaml')
            expect(overview.treeSummary).to.not.include('Notify.php')
        })
    })

    it('marks truncated and skips deep files beyond maxDepth', async () => {
        await withTempRepo(async repo => {
            const provider = createLocalRepoProvider(repo.dir)
            const overview = await buildRepoOverview(provider, {
                maxDepth: 1
            })
            expect(overview.truncated).to.equal(true)
            expect(overview.treeSummary).to.include('- README.md')
            expect(overview.treeSummary).to.include('- guide.md')
            expect(overview.treeSummary).to.include('- old-payment.php')
            expect(overview.treeSummary).to.not.include('Notify.php')
            expect(overview.treeSummary).to.not.include('code_review.yaml')
        })
    })

    it('respects maxFiles passed to provider listing', async () => {
        await withTempRepo(async repo => {
            const provider = createLocalRepoProvider(repo.dir)
            const overview = await buildRepoOverview(provider, {
                maxFiles: 2
            })
            expect(overview.fileCount).to.equal(2)
            expect(overview.topLevel).to.deep.equal(['.aliyun/', '.github/'])
            expect(overview.treeSummary).to.include('  - code_review.yaml')
            expect(overview.treeSummary).to.include(
                '  - payment.instructions.md'
            )
        })
    })

    it('degrades for empty and none providers', async () => {
        const noneOverview = await buildRepoOverview(createNoneRepoProvider())
        expect(noneOverview).to.deep.equal({
            rootPath: '',
            treeSummary: '（仓库文件列表为空或不可用）',
            fileCount: 0,
            topLevel: [],
            truncated: false
        })

        await withTempRepo(
            async repo => {
                const provider = createLocalRepoProvider(repo.dir)
                const empty = await buildRepoOverview(provider)
                expect(empty.fileCount).to.equal(0)
                expect(empty.topLevel).to.deep.equal([])
                expect(empty.truncated).to.equal(false)
                expect(empty.treeSummary).to.equal(
                    '（仓库文件列表为空或不可用）'
                )
            },
            {copyFixtureRepo: false}
        )
    })
})

describe('renderRepoOverview', () => {
    it('renders root path, counts, top-level and tree fence', () => {
        const text = renderRepoOverview({
            rootPath: '/repo/root',
            treeSummary: '- a.txt\n- b.txt',
            fileCount: 5,
            topLevel: ['pkg/', 'a.txt'],
            truncated: true
        })
        expect(text).to.equal(
            [
                '- 仓库根：`/repo/root`',
                '- 文件数量（估算）：5',
                '- 顶层目录/文件：pkg/, a.txt',
                '- 是否截断：是',
                '',
                '目录树摘要：',
                '```text',
                '- a.txt',
                '- b.txt',
                '```'
            ].join('\n')
        )
    })

    it('renders fallback labels when root path and top-level are empty', () => {
        const text = renderRepoOverview({
            rootPath: '',
            treeSummary: '（仓库文件列表为空或不可用）',
            fileCount: 0,
            topLevel: [],
            truncated: false
        })
        expect(text).to.include('- 仓库根：`远端/不可用`')
        expect(text).to.include('- 文件数量（估算）：0')
        expect(text).to.include('- 顶层目录/文件：无')
        expect(text).to.include('- 是否截断：否')
        expect(text).to.include('（仓库文件列表为空或不可用）')
    })
})

describe('renderConfigSummary', () => {
    it('renders packs, ignore count, config path, refs and instructions', () => {
        const config = createDefaultReviewConfig()
        config.enabledPacks = ['payment', 'privacy-security']
        config.ignorePaths = ['vendor/', '**/*.log']
        config.configPath = '.aliyun/code/code_review.yaml'
        config.packInstructions = {
            payment: {strategy: 'prepend', content: 'team context'}
        }
        config.pathInstructions = [
            {
                path: '**/*Payment.php',
                instructions: {
                    payment: {strategy: 'replace', content: 'payment path'}
                }
            }
        ]
        const text = renderConfigSummary(config, [
            {path: '.aliyun/code/code_review.yaml', sha256: 'abc123'}
        ])
        expect(text).to.equal(
            [
                '- 启用规则包：payment, privacy-security',
                '- 忽略规则数量：2',
                '- 配置路径：`.aliyun/code/code_review.yaml`',
                '- 已加载仓库配置：`.aliyun/code/code_review.yaml` (sha256: abc123)',
                '- 整包提示词定制：payment',
                '- 路径级提示词定制：**/*Payment.php'
            ].join('\n')
        )
    })

    it('omits optional lines when refs and instructions are empty', () => {
        const config = createDefaultReviewConfig()
        const text = renderConfigSummary(config)
        const lines = text.split('\n')
        expect(lines).to.have.lengthOf(3)
        expect(text).to.include('- 启用规则包：payment')
        expect(text).to.include('- 忽略规则数量：0')
        expect(text).to.include('- 配置路径：`.aliyun/code/code_review.yaml`')
        expect(text).to.not.include('已加载仓库配置')
        expect(text).to.not.include('整包提示词定制')
        expect(text).to.not.include('路径级提示词定制')
    })
})

describe('buildFileContextText', () => {
    it('renders minimal file context with full diff and file content blocks', () => {
        const text = buildFileContextText({
            filePath: 'src/Pay/Payment.php',
            diffText: '@@ -1 +1 @@\n-old\n+new',
            fileContent: 'full file\ncontent'
        })
        expect(text).to.include(
            '## 待审文件\n\n- 路径：`src/Pay/Payment.php`'
        )
        expect(text).to.include(
            '## 待审查 diff\n\n```diff\n@@ -1 +1 @@\n-old\n+new\n```'
        )
        expect(text).to.include(
            '## 变更文件全文（仅用于理解上下文）\n\n```text\nfull file\ncontent\n```'
        )
        expect(text).to.not.include('## 仓库配置摘要')
        expect(text).to.not.include('## 仓库结构概览')
    })

    it('orders config summary and overlap overview before diff when provided', () => {
        const config = createDefaultReviewConfig()
        config.enabledPacks = ['payment']
        config.configPath = 'custom.yaml'
        const overview = {
            rootPath: '/repo',
            treeSummary: '- README.md',
            fileCount: 1,
            topLevel: ['README.md'],
            truncated: false
        }
        const text = buildFileContextText({
            filePath: 'README.md',
            diffText: 'diff-body',
            fileContent: 'content-body',
            overview,
            config,
            configRefs: [{path: 'custom.yaml', sha256: 'deadbeef'}]
        })
        const order = [
            '## 待审文件',
            '## 仓库配置摘要',
            '## 仓库结构概览',
            '## 待审查 diff',
            '## 变更文件全文（仅用于理解上下文）'
        ]
        const indices = order.map(section => text.indexOf(section))
        expect(indices.every(index => index >= 0)).to.equal(true)
        for (let i = 1; i < indices.length; i++) {
            expect(indices[i]).to.be.greaterThan(indices[i - 1])
        }
        expect(text).to.include(
            '- 已加载仓库配置：`custom.yaml` (sha256: deadbeef)'
        )
        expect(text).to.include('- 仓库根：`/repo`')
        expect(text).to.include('content-body')
    })

    it('truncates diff and file content by maxDiffBytesPerFile', () => {
        const config = createDefaultReviewConfig()
        config.maxDiffBytesPerFile = 25
        const text = buildFileContextText({
            filePath: 'src/Pay/Payment.php',
            diffText: 'd'.repeat(100),
            fileContent: 'f'.repeat(100),
            config
        })
        expect(text).to.include(`${'d'.repeat(25)}\n...[已截断]`)
        expect(text).not.to.include('d'.repeat(26))
        expect(text).to.include(`${'f'.repeat(25)}\n...[已截断]`)
        expect(text).not.to.include('f'.repeat(26))
    })

    it('renders empty file content as an empty text fence', () => {
        const text = buildFileContextText({
            filePath: 'a.txt',
            diffText: ''
        })
        expect(text).to.include(
            '## 变更文件全文（仅用于理解上下文）\n\n```text\n\n```'
        )
    })
})

describe('createContextSummary', () => {
    it('returns zeroed summary for empty trace', () => {
        expect(
            createContextSummary({
                contextModeUsed: 'single_shot',
                toolTrace: []
            })
        ).to.deep.equal({
            contextModeUsed: 'single_shot',
            toolCalls: 0,
            readBytes: 0,
            truncated: false,
            budgetExhausted: false
        })
    })

    it('counts only read and load_rules bytes and detects truncation and budgets', () => {
        const summary = createContextSummary({
            contextModeUsed: 'agent_tools',
            toolTrace: [
                makeTrace({tool: 'read', bytes: 100}),
                makeTrace({tool: 'glob', bytes: 30}),
                makeTrace({tool: 'load_rules', bytes: 50}),
                makeTrace({tool: 'grep', bytes: 20, status: 'truncated'})
            ]
        })
        expect(summary).to.deep.equal({
            contextModeUsed: 'agent_tools',
            toolCalls: 4,
            readBytes: 150,
            truncated: true,
            budgetExhausted: false
        })
    })

    it('treats budget_exhausted as truncated and honors explicit budget flag', () => {
        const summary = createContextSummary({
            contextModeUsed: 'fallback_no_tools',
            toolTrace: [
                makeTrace({
                    tool: 'read',
                    bytes: 40,
                    status: 'budget_exhausted'
                }),
                makeTrace({tool: 'grep', bytes: 10})
            ]
        })
        expect(summary.truncated).to.equal(true)
        expect(summary.budgetExhausted).to.equal(true)
        expect(summary.readBytes).to.equal(40)
        expect(summary.contextModeUsed).to.equal('fallback_no_tools')

        const explicit = createContextSummary({
            contextModeUsed: 'agent_tools',
            toolTrace: [],
            budgetExhausted: true
        })
        expect(explicit.budgetExhausted).to.equal(true)
        expect(explicit.truncated).to.equal(false)
    })
})

describe('summarizeToolTrace', () => {
    it('returns a stable no-tools message for empty traces', () => {
        expect(summarizeToolTrace([])).to.equal('无工具调用')
        expect(summarizeToolTrace(undefined as any)).to.equal('无工具调用')
    })

    it('summarizes tool counts, bytes, denied and budget-exhausted entries', () => {
        const summary = summarizeToolTrace([
            makeTrace({tool: 'read', bytes: 10, status: 'ok'}),
            makeTrace({tool: 'read', bytes: 20, status: 'denied'}),
            makeTrace({tool: 'glob', bytes: 5, status: 'ok'}),
            makeTrace({tool: 'grep', bytes: 7, status: 'budget_exhausted'}),
            makeTrace({tool: 'load_rules', bytes: 3, status: 'truncated'})
        ])
        expect(summary).to.equal(
            'read×2, glob×1, grep×1, load_rules×1；累计 45 字节；拒绝 1 次；预算耗尽 1 次'
        )
    })
})

describe('determineContextModeUsed', () => {
    it('always returns single_shot when configuredMode is single_shot', () => {
        expect(
            determineContextModeUsed({
                configuredMode: 'single_shot',
                sawAgentTools: true,
                sawFallbackNoTools: true
            })
        ).to.equal('single_shot')
        expect(
            determineContextModeUsed({
                configuredMode: 'single_shot',
                sawAgentTools: false,
                sawFallbackNoTools: false
            })
        ).to.equal('single_shot')
    })

    it('returns agent_tools when agent tools were observed in auto mode', () => {
        expect(
            determineContextModeUsed({
                configuredMode: 'auto',
                sawAgentTools: true,
                sawFallbackNoTools: false
            })
        ).to.equal('agent_tools')
        expect(
            determineContextModeUsed({
                configuredMode: 'auto',
                sawAgentTools: true,
                sawFallbackNoTools: true
            })
        ).to.equal('agent_tools')
    })

    it('returns fallback_no_tools only when fallback was seen without agent tools', () => {
        expect(
            determineContextModeUsed({
                configuredMode: 'auto',
                sawAgentTools: false,
                sawFallbackNoTools: true
            })
        ).to.equal('fallback_no_tools')
    })

    it('defaults to single_shot in auto mode without agent or fallback signals', () => {
        expect(
            determineContextModeUsed({
                configuredMode: 'auto',
                sawAgentTools: false,
                sawFallbackNoTools: false
            })
        ).to.equal('single_shot')
    })
})
