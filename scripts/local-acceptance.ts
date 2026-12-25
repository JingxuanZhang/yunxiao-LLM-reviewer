import * as assert from 'assert'
import * as fs from 'fs'
import * as path from 'path'
import {
    parseUnifiedDiffToChangedFiles,
    splitUnifiedDiffSections
} from '../src/code_review_patch'
import {runReviewOnChangedFiles} from '../src/code_review'
import {LlmChat} from '../src/llm_chat'
import {IParams, parseParams} from '../src/params'
import {createLocalRepoProvider} from '../src/repo_provider'
import {renderMarkdownReport} from '../src/report'
import {loadEmbeddedPacks, validateRulePack} from '../src/prompt_pack'
import type {ChangedFile, MrInfo} from '../src/types'
import {setDefaultLogSink} from '../src/util/logger'
import {
    REPO_FIXTURE_DIR,
    loadDiffFixture,
    readFixtureText
} from '../test/helpers/fixtures'
import {
    createChatCompletionResponse,
    createMockOpenAI,
    createMockOpenAIFromFixtures
} from '../test/helpers/mocks'
import {
    formatSpecSyncReport,
    runSpecSyncCheck
} from './check-spec-sync'

interface ScenarioResult {
    id: string
    title: string
    passed: boolean
    details: string[]
    reportFile?: string
}

const silentSink = {
    info(): void {},
    warning(): void {},
    error(): void {},
    debug(): void {}
}

const scenarioOutputs: Record<string, unknown> = {}

function makeParams(overrides: Partial<IParams> = {}): IParams {
    const params = parseParams({} as NodeJS.ProcessEnv)
    params.rulePacks = ['payment']
    params.concurrency = 1
    params.contextMode = 'single_shot'
    params.dedupeComments = true
    params.postSummaryWhenNoFindings = true
    params.notifyOnSkip = false
    params.infraFailureMode = 'mark_unavailable'
    Object.assign(params, overrides)
    return params
}

function makeMrInfo(): MrInfo {
    return {
        orgId: 'local-acceptance',
        repoId: 0,
        repoUrl: '',
        mrLocalId: 0,
        sourceBranch: 'feature/local-acceptance',
        targetBranch: 'main',
        fromCommitId: 'base',
        toCommitId: 'head',
        fromPatchSetId: '',
        toPatchSetId: ''
    }
}

function makeLlmChat(
    openai: any,
    options: {maxRetries?: number} = {}
): LlmChat {
    return new LlmChat({
        apiKey: 'local-acceptance-key',
        modelName: 'deepseek-v3',
        openaiClient: openai,
        sleep: async () => undefined,
        retryBaseDelayMs: 1,
        maxRetries: options.maxRetries ?? 0
    })
}

function changedFilesFromDiff(
    name: string,
    includeFiles?: string[]
): ChangedFile[] {
    const sections = splitUnifiedDiffSections(loadDiffFixture(name)).filter(
        section => {
            if (!includeFiles) {
                return true
            }
            const match = section.match(/^diff --git a\/(\S+) b\/(\S+)/m)
            return match ? includeFiles.includes(match[2]) : false
        }
    )
    return parseUnifiedDiffToChangedFiles(sections.join('\n'))
}

function fixtureConfig(): string {
    return readFixtureText('repo/.aliyun/code/code_review.yaml')
}

function customPaymentDiff(): string {
    return [
        'diff --git a/src/Pay/Payment.php b/src/Pay/Payment.php',
        '--- a/src/Pay/Payment.php',
        '+++ b/src/Pay/Payment.php',
        '@@ -1,4 +1,12 @@',
        ' <?php',
        ' ',
        ' namespace App\\Pay;',
        '+',
        '+class Payment',
        '+{',
        '+    public function pay(float $amount): bool',
        '+    {',
        '+        return Channel::pay($amount);',
        '+    }',
        '+}',
        ''
    ].join('\n')
}

async function runScenario(
    id: string,
    title: string,
    fn: () => Promise<{details: string[]; reportFile?: string}>
): Promise<ScenarioResult> {
    try {
        const outcome = await fn()
        return {id, title, passed: true, ...outcome}
    } catch (error) {
        return {
            id,
            title,
            passed: false,
            details: [
                `FAILED: ${
                    error instanceof Error ? error.stack ?? error.message : String(error)
                }`
            ]
        }
    }
}

async function main(): Promise<number> {
    setDefaultLogSink(silentSink)
    const outDirArg = process.argv.slice(2).find(arg => arg.startsWith('--out-dir='))
    const outDir = outDirArg
        ? path.resolve(outDirArg.slice('--out-dir='.length))
        : path.resolve(__dirname, '../../specs/001-payment-spec-ai-review/acceptance')
    fs.mkdirSync(outDir, {recursive: true})

    const provider = createLocalRepoProvider(REPO_FIXTURE_DIR)
    const results: ScenarioResult[] = []

    results.push(
        await runScenario(
            'scenario-3',
            '本地审查报告（payment 高风险 + mock LLM）',
            async () => {
                const files = changedFilesFromDiff('payment-high-risk', [
                    'src/Pay/Notify.php'
                ])
                const openai = createMockOpenAIFromFixtures(['findings.valid'])
                const core = await runReviewOnChangedFiles({
                    params: makeParams({
                        contextMode: 'single_shot',
                        includePreexisting: false
                    }),
                    mr: makeMrInfo(),
                    triggerType: 'merge_request',
                    changedFiles: files,
                    provider,
                    configText: fixtureConfig(),
                    llmChat: makeLlmChat(openai),
                    runIdPrefix: 'acceptance-s3'
                })
                assert.strictEqual(core.report.status, 'completed')
                assert.ok(core.report.findings.length >= 1)
                assert.ok(
                    core.report.findings.every(
                        finding =>
                            finding.aiAdvisory === true &&
                            finding.humanDecision === 'pending'
                    )
                )
                assert.ok(core.report.humanDecisionNotice.length > 0)
                const markdown = renderMarkdownReport(core.report, {
                    reviewedFileCount: core.reviewedFileCount
                })
                const reportFile = path.join(outDir, 'scenario-3-report.md')
                fs.writeFileSync(reportFile, `${markdown}\n`, 'utf8')
                fs.writeFileSync(
                    path.join(outDir, 'scenario-3-report.json'),
                    `${JSON.stringify(core.report, null, 2)}\n`,
                    'utf8'
                )
                scenarioOutputs['scenario-3'] = core.report
                return {
                    details: [
                        `status=${core.report.status}`,
                        `findings=${core.report.findings.length}`,
                        `risk=${JSON.stringify(core.report.countsByRisk)}`,
                        `packVersion=${core.report.packVersions[0]?.id}@${core.report.packVersions[0]?.version}`
                    ],
                    reportFile
                }
            }
        )
    )

    results.push(
        await runScenario(
            'scenario-4',
            '忽略否定与根锚定 glob',
            async () => {
                const files = changedFilesFromDiff('ignored-files')
                const openai = createMockOpenAIFromFixtures(['no-findings'])
                const core = await runReviewOnChangedFiles({
                    params: makeParams({contextMode: 'single_shot'}),
                    mr: makeMrInfo(),
                    triggerType: 'merge_request',
                    changedFiles: files,
                    provider,
                    configText: fixtureConfig(),
                    llmChat: makeLlmChat(openai),
                    runIdPrefix: 'acceptance-s4'
                })
                const ignored = new Set(
                    core.run.changedFiles
                        .filter(file => file.ignored)
                        .map(file => file.fileName)
                )
                assert.ok(ignored.has('vendor/ignored.php'))
                assert.ok(ignored.has('logs/app.log'))
                assert.ok(ignored.has('root-only.txt'))
                assert.ok(!ignored.has('vendor/keep-this.php'))
                assert.ok(!ignored.has('sub/root-only.txt'))
                scenarioOutputs['scenario-4'] = {
                    ignored: Array.from(ignored).sort(),
                    changedFiles: core.run.changedFiles.map(file => ({
                        fileName: file.fileName,
                        ignored: file.ignored,
                        ignoreReason: file.ignoreReason
                    }))
                }
                const reportFile = path.join(outDir, 'scenario-4-ignores.json')
                fs.writeFileSync(
                    reportFile,
                    `${JSON.stringify(scenarioOutputs['scenario-4'], null, 2)}\n`,
                    'utf8'
                )
                return {
                    details: [
                        `ignored=${Array.from(ignored).sort().join(',')}`,
                        `vendor/keep-this reviewable=${!ignored.has('vendor/keep-this.php')}`
                    ],
                    reportFile
                }
            }
        )
    )

    results.push(
        await runScenario(
            'scenario-5',
            '业务知识加载与隔离标签',
            async () => {
                const files = changedFilesFromDiff('payment-high-risk', [
                    'src/Pay/Notify.php'
                ])
                const openai = createMockOpenAIFromFixtures(['findings.valid'])
                const core = await runReviewOnChangedFiles({
                    params: makeParams({
                        contextMode: 'single_shot',
                        knowledgePaths: ['docs/payment-domain.md']
                    }),
                    mr: makeMrInfo(),
                    triggerType: 'merge_request',
                    changedFiles: files,
                    provider,
                    configText: fixtureConfig(),
                    llmChat: makeLlmChat(openai),
                    runIdPrefix: 'acceptance-s5'
                })
                const knowledgeDocs = core.run.knowledgeRefs
                assert.ok(knowledgeDocs.some(ref => ref.path === 'AGENTS.md'))
                assert.ok(
                    knowledgeDocs.some(
                        ref => ref.path === 'docs/payment-domain.md'
                    )
                )
                assert.ok(
                    knowledgeDocs.every(
                        ref => typeof ref.sha256 === 'string' && ref.sha256.length === 64
                    )
                )
                const userPrompt = String(
                    openai.calls[0]?.messages?.[1]?.content ?? ''
                )
                assert.ok(userPrompt.includes('<repo-knowledge'))
                fs.writeFileSync(
                    path.join(outDir, 'scenario-5-knowledge.json'),
                    `${JSON.stringify(
                        {
                            knowledgeRefs: knowledgeDocs,
                            userPromptExcerpt: userPrompt.slice(0, 4000)
                        },
                        null,
                        2
                    )}\n`,
                    'utf8'
                )
                scenarioOutputs['scenario-5'] = knowledgeDocs
                return {
                    details: [
                        `knowledgeRefs=${knowledgeDocs.length}`,
                        `paths=${knowledgeDocs.map(ref => ref.path).join(',')}`
                    ],
                    reportFile: path.join(outDir, 'scenario-5-knowledge.json')
                }
            }
        )
    )

    results.push(
        await runScenario(
            'scenario-6',
            '模块化规则包与规范同步校验',
            async () => {
                const packs = loadEmbeddedPacks()
                assert.ok(packs.some(pack => pack.id === 'payment'))
                assert.ok(packs.some(pack => pack.id === 'privacy-security'))
                for (const pack of packs) {
                    const errors = validateRulePack(pack)
                    assert.deepStrictEqual(errors, [])
                }
                const sync = runSpecSyncCheck()
                assert.strictEqual(sync.ok, true)
                assert.strictEqual(sync.docHashMatches, true)
                const reportText = formatSpecSyncReport(sync)
                const reportFile = path.join(outDir, 'scenario-6-spec-sync.txt')
                fs.writeFileSync(reportFile, reportText, 'utf8')
                scenarioOutputs['scenario-6'] = sync
                return {
                    details: [
                        `packs=${packs.map(pack => `${pack.id}@${pack.version}`).join(',')}`,
                        `rules=${packs.map(pack => `${pack.id}:${(pack.rules ?? []).length}`).join(',')}`,
                        `specSync=${sync.ok ? 'PASS' : 'FAIL'}`
                    ],
                    reportFile
                }
            }
        )
    )

    results.push(
        await runScenario(
            'scenario-10',
            '仓库 YAML 的 pack_instructions / path_instructions 覆盖',
            async () => {
                const paymentFiles =
                    parseUnifiedDiffToChangedFiles(customPaymentDiff())
                const paymentOpenai =
                    createMockOpenAIFromFixtures(['no-findings'])
                const paymentCore = await runReviewOnChangedFiles({
                    params: makeParams({contextMode: 'single_shot'}),
                    mr: makeMrInfo(),
                    triggerType: 'merge_request',
                    changedFiles: paymentFiles,
                    provider,
                    configText: fixtureConfig(),
                    llmChat: makeLlmChat(paymentOpenai),
                    runIdPrefix: 'acceptance-s10-payment'
                })
                const paymentPrompt = String(
                    paymentOpenai.calls[0]?.messages?.[0]?.content ?? ''
                )
                assert.ok(
                    paymentPrompt.includes('支付模块专用审查提示词'),
                    `status=${paymentCore.report.status};skipped=${JSON.stringify(
                        paymentCore.skippedFiles
                    )};calls=${paymentOpenai.calls.length};prompt=${paymentPrompt.slice(0, 500)}`
                )
                assert.ok(!paymentPrompt.includes('本公司支付业务背景'))
                assert.ok(paymentPrompt.includes('L0 内置安全与输出契约'))

                const notifyFiles = changedFilesFromDiff('payment-high-risk', [
                    'src/Pay/Notify.php'
                ])
                const notifyOpenai =
                    createMockOpenAIFromFixtures(['no-findings'])
                const notifyCore = await runReviewOnChangedFiles({
                    params: makeParams({contextMode: 'single_shot'}),
                    mr: makeMrInfo(),
                    triggerType: 'merge_request',
                    changedFiles: notifyFiles,
                    provider,
                    configText: fixtureConfig(),
                    llmChat: makeLlmChat(notifyOpenai),
                    runIdPrefix: 'acceptance-s10-notify'
                })
                const notifyPrompt = String(
                    notifyOpenai.calls[0]?.messages?.[0]?.content ?? ''
                )
                assert.ok(notifyPrompt.includes('本公司支付业务背景'))
                assert.ok(!notifyPrompt.includes('支付模块专用审查提示词'))
                assert.ok(notifyPrompt.includes('L0 内置安全与输出契约'))

                const reportFile = path.join(
                    outDir,
                    'scenario-10-prompt-override.json'
                )
                fs.writeFileSync(
                    reportFile,
                    `${JSON.stringify(
                        {
                            paymentConfigRefs: paymentCore.run.configRefs,
                            paymentConfigSnapshot:
                                paymentCore.run.configSnapshot,
                            paymentSystemPromptExcerpt:
                                paymentPrompt.slice(0, 5000),
                            notifySystemPromptExcerpt:
                                notifyPrompt.slice(0, 5000)
                        },
                        null,
                        2
                    )}\n`,
                    'utf8'
                )
                scenarioOutputs['scenario-10'] = {
                    payment: paymentCore.run.configRefs,
                    notify: notifyCore.run.configRefs
                }
                return {
                    details: [
                        'pack prepend applied on non-path-matched file',
                        'path replace applied for **/*Payment.php (after pack prepend)',
                        'L0 safety/output contract preserved'
                    ],
                    reportFile
                }
            }
        )
    )

    results.push(
        await runScenario(
            'scenario-11',
            '只读上下文工具、路径拒绝、load_rules 与预算记录',
            async () => {
                const files = changedFilesFromDiff('payment-high-risk', [
                    'src/Pay/Notify.php'
                ])
                const params = makeParams({
                    contextMode: 'auto',
                    maxInlineRules: 1
                })
                const pack = loadEmbeddedPacks().find(item => item.id === 'payment')
                assert.ok(pack)
                const packRules = pack.rules ?? []
                const ruleForLoad = packRules[packRules.length - 1].ruleId
                const openai = createMockOpenAI(async (_request, callIndex) => {
                    if (callIndex === 0) {
                        return createChatCompletionResponse('', {
                            toolCalls: [
                                {
                                    id: 'call_read',
                                    type: 'function',
                                    function: {
                                        name: 'read',
                                        arguments: JSON.stringify({
                                            path: 'src/Pay/Notify.php'
                                        })
                                    }
                                },
                                {
                                    id: 'call_grep',
                                    type: 'function',
                                    function: {
                                        name: 'grep',
                                        arguments: JSON.stringify({
                                            pattern: 'trade_state',
                                            pathGlobs: ['src/**']
                                        })
                                    }
                                },
                                {
                                    id: 'call_load_rules',
                                    type: 'function',
                                    function: {
                                        name: 'load_rules',
                                        arguments: JSON.stringify({
                                            ruleIds: [ruleForLoad]
                                        })
                                    }
                                },
                                {
                                    id: 'call_denied',
                                    type: 'function',
                                    function: {
                                        name: 'read',
                                        arguments: JSON.stringify({
                                            path: '.git/config'
                                        })
                                    }
                                }
                            ]
                        })
                    }
                    return createChatCompletionResponse(
                        JSON.stringify({
                            findings: [
                                {
                                    ruleId: 'PAY-CB-001',
                                    riskLevel: 'high',
                                    line: 8,
                                    summary: '回调直接以通知状态作为支付成功依据',
                                    evidence:
                                        "if ($notify['trade_state'] === 'SUCCESS') {",
                                    reason: '回调可能伪造、延迟或丢失',
                                    suggestion: '回调仅作为通知，主动查询确认',
                                    confidence: 'high'
                                }
                            ]
                        })
                    )
                })
                const core = await runReviewOnChangedFiles({
                    params,
                    mr: makeMrInfo(),
                    triggerType: 'merge_request',
                    changedFiles: files,
                    provider,
                    configText: fixtureConfig(),
                    llmChat: makeLlmChat(openai),
                    runIdPrefix: 'acceptance-s11'
                })
                assert.strictEqual(core.run.contextModeUsed, 'agent_tools')
                assert.ok(core.run.toolTrace.length >= 4)
                assert.ok(
                    core.run.toolTrace.some(
                        entry =>
                            entry.tool === 'read' &&
                            entry.status === 'ok' &&
                            entry.argsSummary.path === 'src/Pay/Notify.php'
                    )
                )
                assert.ok(
                    core.run.toolTrace.some(
                        entry =>
                            entry.tool === 'read' && entry.status === 'denied'
                    )
                )
                assert.ok(
                    core.run.toolTrace.some(
                        entry => entry.tool === 'load_rules'
                    )
                )
                assert.strictEqual(core.run.toolTrace.filter(
                    entry =>
                        entry.tool === 'read' &&
                        entry.argsSummary.path === '.git/config'
                )[0]?.status, 'denied')
                const firstRequest = openai.calls[0] as any
                assert.ok(
                    Array.isArray(firstRequest.tools) &&
                        firstRequest.tools.length >= 4
                )
                const reportFile = path.join(outDir, 'scenario-11-tools.json')
                fs.writeFileSync(
                    reportFile,
                    `${JSON.stringify(
                        {
                            contextModeUsed: core.run.contextModeUsed,
                            ruleDisclosure: core.run.ruleDisclosure,
                            toolTrace: core.run.toolTrace,
                            contextSummary: core.report.contextSummary,
                            loadedRuleForTool: ruleForLoad
                        },
                        null,
                        2
                    )}\n`,
                    'utf8'
                )
                scenarioOutputs['scenario-11'] = core.report.contextSummary
                return {
                    details: [
                        `contextModeUsed=${core.run.contextModeUsed}`,
                        `toolTrace=${core.run.toolTrace.length}`,
                        `loadedRuleForTool=${ruleForLoad}`,
                        `deniedTrace=${core.run.toolTrace.filter(entry => entry.status === 'denied').length}`
                    ],
                    reportFile
                }
            }
        )
    )

    results.push(
        await runScenario(
            'scenario-12',
            '渐进披露与 load_rules/工具预算',
            async () => {
                const files = changedFilesFromDiff('payment-high-risk', [
                    'src/Pay/Notify.php'
                ])
                const openai = createMockOpenAIFromFixtures(['no-findings'])
                const core = await runReviewOnChangedFiles({
                    params: makeParams({
                        contextMode: 'single_shot',
                        maxInlineRules: 3
                    }),
                    mr: makeMrInfo(),
                    triggerType: 'merge_request',
                    changedFiles: files,
                    provider,
                    configText: fixtureConfig(),
                    llmChat: makeLlmChat(openai),
                    runIdPrefix: 'acceptance-s12'
                })
                const disclosure = core.run.ruleDisclosure
                assert.strictEqual(disclosure.truncated, true)
                assert.strictEqual(disclosure.selectedRuleIds.length, 3)
                assert.ok(disclosure.catalogRuleIds.length > 0)
                const systemPrompt = String(
                    openai.calls[0]?.messages?.[0]?.content ?? ''
                )
                assert.ok(systemPrompt.includes('load_rules'))
                assert.ok(systemPrompt.includes('L0 内置安全与输出契约'))
                const reportFile = path.join(
                    outDir,
                    'scenario-12-progressive-disclosure.json'
                )
                fs.writeFileSync(
                    reportFile,
                    `${JSON.stringify(
                        {
                            ruleDisclosure: disclosure,
                            packVersions: core.report.packVersions,
                            systemPromptExcerpt: systemPrompt.slice(0, 4000)
                        },
                        null,
                        2
                    )}\n`,
                    'utf8'
                )
                scenarioOutputs['scenario-12'] = disclosure
                return {
                    details: [
                        `selected=${disclosure.selectedRuleIds.length}`,
                        `catalog=${disclosure.catalogRuleIds.length}`,
                        `truncated=${disclosure.truncated}`,
                        'load_rules instruction present'
                    ],
                    reportFile
                }
            }
        )
    )

    const summary = {
        generatedAt: new Date().toISOString(),
        nodeVersion: process.version,
        results
    }
    fs.writeFileSync(
        path.join(outDir, 'us2-local-acceptance.json'),
        `${JSON.stringify(summary, null, 2)}\n`,
        'utf8'
    )
    const lines = [
        '# US2 本地等价验收证据',
        '',
        `- 生成时间: ${summary.generatedAt}`,
        `- Node: ${summary.nodeVersion}`,
        '',
        '| 场景 | 标题 | 结果 | 证据 |',
        '|------|------|------|------|',
        ...results.map(
            result =>
                `| ${result.id} | ${result.title} | ${
                    result.passed ? 'PASS' : 'FAIL'
                } | ${result.reportFile ? path.basename(result.reportFile) : '-'} |`
        ),
        '',
        '## 详情',
        '',
        ...results.flatMap(result => [
            `### ${result.id} ${result.title} — ${
                result.passed ? 'PASS' : 'FAIL'
            }`,
            '',
            ...result.details.map(detail => `- ${detail}`),
            ''
        ])
    ]
    fs.writeFileSync(
        path.join(outDir, 'us2-local-acceptance.md'),
        `${lines.join('\n')}\n`,
        'utf8'
    )
    process.stdout.write(`${lines.join('\n')}\n`)

    setDefaultLogSink(null)
    return results.every(result => result.passed) ? 0 : 1
}

if (require.main === module) {
    main()
        .then(code => {
            process.exitCode = code
        })
        .catch(error => {
            process.stderr.write(`${String(error)}\n`)
            process.exitCode = 1
        })
}


