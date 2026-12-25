import {expect} from 'chai'
import {loadEmbeddedPacks} from '../src/prompt_pack'
import {
    buildReport,
    computeFindingId,
    computeRunKey,
    confidenceLabel,
    countByRisk,
    dedupeFindings,
    highestRiskOf,
    HUMAN_DECISION_NOTICE,
    normalizeFindings,
    renderGlobalSummary,
    renderInlineComment,
    renderJsonReport,
    renderMarkdownReport,
    riskLabel,
    sanitizeFindingText,
    serializeCommentKey
} from '../src/report'
import type {
    ChangedFile,
    KnowledgeRef,
    ReviewFinding,
    ReviewRun,
    RulePack,
    ToolTraceEntry
} from '../src/types'

function paymentPack(): RulePack {
    return JSON.parse(JSON.stringify(loadEmbeddedPacks()))[0] as RulePack
}

function makeFinding(overrides: Partial<ReviewFinding> = {}): ReviewFinding {
    const base: ReviewFinding = {
        id: 'finding-1',
        packId: 'payment',
        packVersion: '1.0.0',
        ruleId: 'PAY-CB-001',
        riskLevel: 'high',
        aiAdvisory: true,
        origin: 'introduced',
        file: 'src/Pay/Notify.php',
        line: 8,
        summary: '回调处理直接以通知状态作为支付成功依据',
        evidence: "if ($notify['trade_state'] === 'SUCCESS') {",
        reason: '回调可能伪造、延迟或丢失',
        suggestion: '回调仅作为触发，先调用渠道查询接口确认',
        specRef: {
            document: '支付开发规范_精简版_V1.0.md',
            version: 'V1.0',
            clause: '回调处理'
        },
        confidence: 'high',
        humanDecision: 'pending'
    }
    return {...base, ...overrides}
}

function makeChangedFile(overrides: Partial<ChangedFile> = {}): ChangedFile {
    return {
        fileName: 'src/Pay/Notify.php',
        changeType: 'modified',
        ignored: false,
        candidatePacks: ['payment'],
        hunks: [],
        addedLineNumbers: [8],
        diffBytes: 10,
        ...overrides
    }
}

function makeRun(overrides: Partial<ReviewRun> = {}): ReviewRun {
    const base: ReviewRun = {
        runId: 'local-45-1',
        triggerType: 'merge_request',
        mr: {
            orgId: 'mock-org',
            repoId: 10001,
            repoUrl: 'https://codeup.aliyun.com/mock-org/mock-repo.git',
            mrLocalId: 45,
            sourceBranch: 'feature/payment-callback',
            targetBranch: 'main',
            fromCommitId: 'basecommit000001',
            toCommitId: 'headcommit000045',
            fromPatchSetId: 'patch-base-001',
            toPatchSetId: 'patch-head-002'
        },
        configSnapshot: {},
        configRefs: [],
        packVersions: [],
        ruleDisclosure: {
            selectedRuleIds: [],
            catalogRuleIds: [],
            loadedOnDemandRuleIds: [],
            truncated: false
        },
        knowledgeRefs: [],
        contextModeUsed: 'single_shot',
        toolTrace: [],
        changedFiles: [],
        status: 'completed',
        errors: [],
        findings: [],
        countsByRisk: {high: 0, medium: 0, low: 0, info: 0},
        startedAt: '2026-12-24T00:00:00.000Z',
        finishedAt: '2026-12-24T00:00:01.000Z',
        postedCommentKeys: []
    }
    return {...base, ...overrides}
}

function validDraft(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        ruleId: 'PAY-CB-001',
        riskLevel: 'high',
        line: 8,
        summary: '回调直接成功',
        evidence: 'if ($notify["trade_state"] === "SUCCESS") {',
        reason: '未主动查询确认',
        suggestion: '先查询再推进订单',
        confidence: 'high',
        ...overrides
    }
}

describe('report', () => {
    describe('sanitizeFindingText', () => {
        it('keeps safe text unchanged and flags redacted secrets', () => {
            expect(sanitizeFindingText('safe text')).to.deep.equal({
                text: 'safe text',
                redacted: false
            })

            const sanitized = sanitizeFindingText(
                'password=supersecret123 Bearer abcdefghijklmnopqrstuvwxyz0123456789'
            )
            expect(sanitized.redacted).to.equal(true)
            expect(sanitized.text).to.not.include('supersecret123')
            expect(sanitized.text).to.not.include(
                'abcdefghijklmnopqrstuvwxyz0123456789'
            )
            expect(sanitized.text).to.include('[REDACTED]')
        })

        it('returns empty text for non-string input', () => {
            expect(sanitizeFindingText(undefined as unknown as string)).to.deep.equal({
                text: '',
                redacted: false
            })
        })
    })

    describe('normalizeFindings', () => {
        it('labels AI suggestions and applies pack/spec metadata plus clause fallback', () => {
            const pack = paymentPack()
            const result = normalizeFindings(
                [
                    validDraft(),
                    validDraft({
                        ruleId: 'PAY-MONEY-001',
                        riskLevel: 'medium',
                        line: '9'
                    })
                ],
                {
                    pack,
                    filePath: 'src/Pay/Notify.php',
                    addedLineNumbers: [8, 9],
                    includePreexisting: false
                }
            )

            expect(result.warnings).to.deep.equal([])
            expect(result.findings).to.have.length(2)
            const first = result.findings[0]
            expect(first.id).to.equal(
                computeFindingId(
                    pack.id,
                    'src/Pay/Notify.php',
                    8,
                    'PAY-CB-001',
                    '回调直接成功'
                )
            )
            expect(first.aiAdvisory).to.equal(true)
            expect(first.humanDecision).to.equal('pending')
            expect(first.origin).to.equal('introduced')
            expect(first.packId).to.equal('payment')
            expect(first.packVersion).to.equal(pack.version)
            expect(first.specRef).to.deep.equal({
                document: pack.specRef.document,
                version: pack.specRef.version,
                clause: 'PAY-CB-001'
            })
            expect(first.confidence).to.equal('high')
            expect(first.uncertainty).to.equal(undefined)

            const second = result.findings[1]
            expect(second.line).to.equal(9)
            expect(second.specRef.clause).to.equal('PAY-AMT-001')
            expect(second.packId).to.equal('payment')
        })

        it('respects explicit specRef clause and packIdOverride', () => {
            const pack = paymentPack()
            const result = normalizeFindings(
                [
                    validDraft({
                        specRef: {clause: '自定义条款'},
                        confidence: 'unsupported',
                        uncertainty: '上下文不足'
                    })
                ],
                {
                    pack,
                    filePath: 'src/Pay/Notify.php',
                    addedLineNumbers: [8],
                    includePreexisting: false,
                    packIdOverride: 'custom-pack'
                }
            )
            expect(result.findings).to.have.length(1)
            expect(result.findings[0].packId).to.equal('custom-pack')
            expect(result.findings[0].specRef.clause).to.equal('自定义条款')
            expect(result.findings[0].confidence).to.equal(undefined)
            expect(result.findings[0].uncertainty).to.equal('上下文不足')
        })

        it('filters pre-existing findings based on added lines unless included', () => {
            const pack = paymentPack()
            const excluded = normalizeFindings([validDraft({line: 99})], {
                pack,
                filePath: 'src/Pay/Notify.php',
                addedLineNumbers: [8],
                includePreexisting: false
            })
            expect(excluded.findings).to.have.length(0)
            expect(
                excluded.warnings.some(warning =>
                    warning.includes('位于非新增行(99)')
                )
            ).to.equal(true)

            const included = normalizeFindings([validDraft({line: 99})], {
                pack,
                filePath: 'src/Pay/Notify.php',
                addedLineNumbers: [8],
                includePreexisting: true
            })
            expect(included.findings).to.have.length(1)
            expect(included.findings[0].origin).to.equal('pre_existing')
            expect(included.warnings).to.deep.equal([])
        })

        it('drops invalid drafts and reports warnings', () => {
            const pack = paymentPack()
            const result = normalizeFindings(
                [
                    null,
                    validDraft({ruleId: ''}),
                    validDraft({riskLevel: 'critical'}),
                    validDraft({line: 0}),
                    validDraft({line: 1.5}),
                    validDraft({line: 'abc'}),
                    validDraft({summary: '   '}),
                    validDraft({suggestion: ''})
                ],
                {
                    pack,
                    filePath: 'src/Pay/Notify.php',
                    addedLineNumbers: [1, 8],
                    includePreexisting: true
                }
            )
            expect(result.findings).to.have.length(0)
            expect(result.warnings).to.have.length(8)
            expect(result.warnings[0]).to.include('findings[0] 不是对象')
            expect(result.warnings[1]).to.include('缺少必填字段')
            expect(result.warnings[2]).to.include('riskLevel 不在启用包')
            expect(result.warnings[3]).to.include('line 不是正整数')
            expect(result.warnings[4]).to.include('line 不是正整数')
            expect(result.warnings[5]).to.include('line 不是正整数')
            expect(result.warnings[6]).to.include('缺少必填字段')
        })

        it('sanitizes sensitive content and marks uncertainty', () => {
            const pack = paymentPack()
            const result = normalizeFindings(
                [
                    validDraft({
                        summary: 'password=supersecret123',
                        reason: 'Bearer abcdefghijklmnopqrstuvwxyz0123456789',
                        suggestion: 'api_key: sk-abcdefghijklmnopqrstuvwxyz123456',
                        evidence: 'token=abc123456789'
                    })
                ],
                {
                    pack,
                    filePath: 'src/Pay/Notify.php',
                    addedLineNumbers: [8],
                    includePreexisting: false
                }
            )
            expect(result.findings).to.have.length(1)
            const finding = result.findings[0]
            expect(finding.summary).to.equal('password=[REDACTED]')
            expect(finding.reason).to.not.include(
                'abcdefghijklmnopqrstuvwxyz0123456789'
            )
            expect(finding.suggestion).to.not.include(
                'sk-abcdefghijklmnopqrstuvwxyz123456'
            )
            expect(finding.evidence).to.not.include('abc123456789')
            expect(finding.uncertainty).to.equal(
                '证据或原因包含疑似敏感信息，已脱敏，请人工核实'
            )
        })

        it('dedupes drafts by id/location within a single normalization pass', () => {
            const pack = paymentPack()
            const result = normalizeFindings(
                [
                    validDraft(),
                    validDraft({summary: '另一个摘要'}),
                    validDraft({ruleId: 'PAY-MONEY-001', riskLevel: 'medium'})
                ],
                {
                    pack,
                    filePath: 'src/Pay/Notify.php',
                    addedLineNumbers: [8],
                    includePreexisting: false
                }
            )
            expect(result.findings).to.have.length(2)
            expect(result.findings.map(item => item.ruleId)).to.deep.equal([
                'PAY-CB-001',
                'PAY-MONEY-001'
            ])
        })
    })

    describe('dedupeFindings / risk helpers', () => {
        it('dedupes by id and by pack/file/line/rule location', () => {
            const first = makeFinding({id: 'a'})
            const duplicateId = makeFinding({id: 'a', line: 99, ruleId: 'OTHER'})
            const duplicateLocation = makeFinding({
                id: 'b',
                summary: 'different summary'
            })
            const distinct = makeFinding({id: 'c', line: 9})
            expect(
                dedupeFindings([
                    first,
                    duplicateId,
                    duplicateLocation,
                    distinct
                ]).map(item => item.id)
            ).to.deep.equal(['a', 'c'])
        })

        it('counts by risk and picks the highest risk in severity order', () => {
            const findings = [
                makeFinding({id: '1', riskLevel: 'info'}),
                makeFinding({id: '2', riskLevel: 'medium'}),
                makeFinding({id: '3', riskLevel: 'medium'}),
                makeFinding({id: '4', riskLevel: 'low'})
            ]
            const counts = countByRisk(findings)
            expect(counts).to.deep.equal({
                high: 0,
                medium: 2,
                low: 1,
                info: 1
            })
            expect(highestRiskOf(counts)).to.equal('medium')
            expect(
                highestRiskOf({high: 0, medium: 0, low: 0, info: 0})
            ).to.equal(null)
            expect(
                highestRiskOf({high: 1, medium: 1, low: 1, info: 1})
            ).to.equal('high')
        })
    })

    describe('labels', () => {
        it('maps risk and confidence labels with safe fallbacks', () => {
            expect(riskLabel('high')).to.equal('高危资金风险')
            expect(riskLabel('medium')).to.equal('中危规范偏离')
            expect(riskLabel('low')).to.equal('低风险建议')
            expect(riskLabel('info')).to.equal('信息提示')
            expect(riskLabel('custom')).to.equal('custom')
            expect(riskLabel(undefined)).to.equal('信息提示')
            expect(confidenceLabel('high')).to.equal('高')
            expect(confidenceLabel('medium')).to.equal('中')
            expect(confidenceLabel('low')).to.equal('低')
            expect(confidenceLabel(undefined)).to.equal('未提供')
        })
    })

    describe('buildReport', () => {
        it('builds report metadata, risk counts, tool summary, skipped files and errors', () => {
            const f1 = makeFinding({id: 'f1', riskLevel: 'high'})
            const f2 = makeFinding({
                id: 'f2',
                riskLevel: 'medium',
                line: 9
            })
            const trace: ToolTraceEntry[] = [
                {
                    tool: 'read',
                    argsSummary: {path: 'a'},
                    resultCount: 1,
                    bytes: 100,
                    durationMs: 2,
                    status: 'ok'
                },
                {
                    tool: 'load_rules',
                    argsSummary: {ruleIds: ['R']},
                    resultCount: 1,
                    bytes: 50,
                    durationMs: 2,
                    status: 'ok'
                },
                {
                    tool: 'grep',
                    argsSummary: {pattern: 'x'},
                    resultCount: 2,
                    bytes: 999,
                    durationMs: 2,
                    status: 'truncated'
                },
                {
                    tool: 'read',
                    argsSummary: {path: 'b'},
                    resultCount: 1,
                    bytes: 20,
                    durationMs: 2,
                    status: 'budget_exhausted'
                }
            ]
            const knowledgeRefs: KnowledgeRef[] = [
                {
                    path: 'AGENTS.md',
                    sha256: 'c'.repeat(64),
                    originalBytes: 2048,
                    loadedBytes: 2048,
                    truncated: false,
                    status: 'loaded',
                    mode: 'full'
                }
            ]
            const run = makeRun({
                status: 'partial',
                findings: [f1, f2, makeFinding({id: 'f1', line: 99})],
                packVersions: [
                    {
                        id: 'payment',
                        version: '1.0.0',
                        specRef: {
                            document: '支付开发规范_精简版_V1.0.md',
                            version: 'V1.0',
                            sha256: 'a'.repeat(64)
                        },
                        effectivePromptHash: 'prompt-hash'
                    }
                ],
                configRefs: [
                    {
                        path: '.aliyun/code/code_review.yaml',
                        sha256: 'b'.repeat(64)
                    }
                ],
                knowledgeRefs,
                ruleDisclosure: {
                    selectedRuleIds: ['PAY-CB-001'],
                    catalogRuleIds: ['PAY-X'],
                    loadedOnDemandRuleIds: [],
                    truncated: false
                },
                contextModeUsed: 'agent_tools',
                toolTrace: trace,
                changedFiles: [
                    makeChangedFile({fileName: 'a.php', ignored: true}),
                    makeChangedFile({
                        fileName: 'b.php',
                        changeType: 'deleted'
                    }),
                    makeChangedFile({
                        fileName: 'c.php',
                        changeType: 'binary'
                    }),
                    makeChangedFile({
                        fileName: 'd.php',
                        candidatePacks: []
                    }),
                    makeChangedFile({fileName: 'e.php'})
                ],
                errors: [
                    {
                        category: 'timeout',
                        message: 'timed out',
                        file: 'src/Pay/Notify.php',
                        retriable: true,
                        statusCode: 504
                    }
                ]
            })

            const report = buildReport(run, {reviewedFileCount: 2})
            expect(report.runId).to.equal(run.runId)
            expect(report.status).to.equal('partial')
            expect(report.mrUrl).to.equal(
                'https://codeup.aliyun.com/mock-org/mock-repo/change/45'
            )
            expect(report.packVersions).to.deep.equal(run.packVersions)
            expect(report.configRefs).to.deep.equal(run.configRefs)
            expect(report.knowledgeRefs).to.deep.equal(knowledgeRefs)
            expect(report.ruleDisclosure).to.deep.equal(run.ruleDisclosure)
            expect(report.findings.map(item => item.id)).to.deep.equal([
                'f1',
                'f2'
            ])
            expect(report.countsByRisk).to.deep.equal({
                high: 1,
                medium: 1,
                low: 0,
                info: 0
            })
            expect(report.highestRisk).to.equal('high')
            expect(report.contextSummary).to.deep.equal({
                contextModeUsed: 'agent_tools',
                toolCalls: 4,
                readBytes: 170,
                truncated: true,
                budgetExhausted: true
            })
            expect(report.toolTrace).to.deep.equal(trace)
            expect(report.skippedFiles).to.deep.equal([
                {reason: 'ignored', count: 1},
                {reason: 'deleted_or_binary', count: 2},
                {reason: 'no_trigger', count: 1}
            ])
            expect(report.partialErrors).to.deep.equal([
                {
                    file: 'src/Pay/Notify.php',
                    category: 'timeout',
                    message: 'timed out'
                }
            ])
            expect(report.humanDecisionNotice).to.equal(HUMAN_DECISION_NOTICE)
            expect(Number.isNaN(Date.parse(report.generatedAt))).to.equal(false)
            expect(report.reviewedFileCount).to.equal(2)
        })

        it('applies defaults for optional run fields and empty mr url', () => {
            const run = makeRun({
                configRefs: undefined as unknown as ReviewRun['configRefs'],
                packVersions: undefined as unknown as ReviewRun['packVersions'],
                knowledgeRefs:
                    undefined as unknown as ReviewRun['knowledgeRefs'],
                ruleDisclosure:
                    undefined as unknown as ReviewRun['ruleDisclosure'],
                contextModeUsed:
                    undefined as unknown as ReviewRun['contextModeUsed'],
                toolTrace: undefined as unknown as ReviewRun['toolTrace'],
                errors: undefined as unknown as ReviewRun['errors'],
                findings: undefined as unknown as ReviewRun['findings'],
                changedFiles:
                    undefined as unknown as ReviewRun['changedFiles'],
                mr: {
                    ...makeRun().mr,
                    repoUrl: ''
                }
            })
            const report = buildReport(run)
            expect(report.mrUrl).to.equal('')
            expect(report.packVersions).to.deep.equal([])
            expect(report.configRefs).to.deep.equal([])
            expect(report.knowledgeRefs).to.deep.equal([])
            expect(report.ruleDisclosure).to.deep.equal({
                selectedRuleIds: [],
                catalogRuleIds: [],
                loadedOnDemandRuleIds: [],
                truncated: false
            })
            expect(report.contextSummary).to.deep.equal({
                contextModeUsed: 'single_shot',
                toolCalls: 0,
                readBytes: 0,
                truncated: false,
                budgetExhausted: false
            })
            expect(report.findings).to.deep.equal([])
            expect(report.skippedFiles).to.deep.equal([])
            expect(report.partialErrors).to.deep.equal([])
            expect(report.highestRisk).to.equal(null)
        })
    })

    describe('computeRunKey', () => {
        it('is deterministic, order-insensitive and sensitive to findings/commit/packs', () => {
            const input = {
                mrLocalId: 45,
                toCommitId: 'headcommit000045',
                packVersions: [
                    {id: 'payment', version: '1.0.0', effectivePromptHash: 'h1'},
                    {id: 'privacy-security', version: '1.0.0', effectivePromptHash: 'h2'}
                ],
                findings: [{id: 'b'}, {id: 'a'}]
            }
            const key = computeRunKey(input)
            expect(key).to.match(/^[a-f0-9]{40}$/)
            expect(
                computeRunKey({
                    ...input,
                    packVersions: [...input.packVersions].reverse(),
                    findings: [...input.findings].reverse()
                })
            ).to.equal(key)
            expect(
                computeRunKey({...input, toCommitId: 'headcommit000099'})
            ).to.not.equal(key)
            expect(
                computeRunKey({
                    ...input,
                    findings: [{id: 'a'}, {id: 'c'}]
                })
            ).to.not.equal(key)
            expect(
                computeRunKey({
                    ...input,
                    packVersions: [
                        {id: 'payment', version: '1.0.0', effectivePromptHash: 'h9'}
                    ]
                })
            ).to.not.equal(key)
        })
    })

    describe('renderGlobalSummary', () => {
        it('renders status, risk, rule/config/knowledge disclosure, context and trace summary', () => {
            const trace: ToolTraceEntry[] = [
                {
                    tool: 'read',
                    argsSummary: {path: 'a'},
                    resultCount: 1,
                    bytes: 1024,
                    durationMs: 2,
                    status: 'ok'
                },
                {
                    tool: 'grep',
                    argsSummary: {pattern: 'x'},
                    resultCount: 1,
                    bytes: 100,
                    durationMs: 2,
                    status: 'denied'
                },
                {
                    tool: 'read',
                    argsSummary: {path: 'b'},
                    resultCount: 1,
                    bytes: 100,
                    durationMs: 2,
                    status: 'budget_exhausted'
                }
            ]
            const findings = [
                makeFinding({
                    id: 'f1',
                    riskLevel: 'high',
                    confidence: 'high',
                    uncertainty: '上下文不足'
                }),
                makeFinding({
                    id: 'f2',
                    riskLevel: 'medium',
                    confidence: 'low',
                    line: 9
                })
            ]
            const run = makeRun({
                status: 'partial',
                findings,
                packVersions: [
                    {
                        id: 'payment',
                        version: '1.0.0',
                        specRef: {
                            document: '支付开发规范_精简版_V1.0.md',
                            version: 'V1.0',
                            sha256: 'a'.repeat(64)
                        },
                        effectivePromptHash: 'prompt-hash'
                    }
                ],
                configRefs: [
                    {
                        path: '.aliyun/code/code_review.yaml',
                        sha256: 'b'.repeat(64)
                    }
                ],
                knowledgeRefs: [
                    {
                        path: 'AGENTS.md',
                        sha256: 'c'.repeat(64),
                        originalBytes: 2048,
                        loadedBytes: 1024,
                        truncated: true,
                        status: 'loaded',
                        mode: 'excerpt'
                    },
                    {
                        path: 'missing.md',
                        sha256: '',
                        originalBytes: 0,
                        loadedBytes: 0,
                        truncated: false,
                        status: 'missing'
                    }
                ],
                ruleDisclosure: {
                    selectedRuleIds: ['PAY-CB-001', 'PAY-MONEY-001'],
                    catalogRuleIds: ['PAY-X'],
                    loadedOnDemandRuleIds: ['PAY-X'],
                    truncated: true
                },
                contextModeUsed: 'agent_tools',
                toolTrace: trace,
                errors: [
                    {
                        category: 'timeout',
                        message: 'timed out',
                        file: 'src/Pay/Notify.php'
                    }
                ]
            })
            const report = buildReport(run, {
                skippedFiles: [{reason: 'ignored', count: 2}],
                reviewedFileCount: 1
            })
            const summary = renderGlobalSummary(report, {
                runKey: 'run-key-1',
                reviewedFileCount: 1
            })

            expect(summary).to.include('## 🤖 AI 支付规范审查报告（AI 建议）')
            expect(summary).to.include('审查状态：`partial`')
            expect(summary).to.include('最高风险建议：高危资金风险（1）')
            expect(summary).to.include(
                '风险分布：高危 1 · 中危 1 · 低风险 0 · 信息 0'
            )
            expect(summary).to.include('`payment@1.0.0`')
            expect(summary).to.include('支付开发规范_精简版_V1.0.md')
            expect(summary).to.include('a'.repeat(64))
            expect(summary).to.include('prompt-hash')
            expect(summary).to.include('`.aliyun/code/code_review.yaml`')
            expect(summary).to.include('b'.repeat(64))
            expect(summary).to.include(
                '本轮完整注入规则 2 条（PAY-CB-001, PAY-MONEY-001）'
            )
            expect(summary).to.include('其余 1 条仅索引')
            expect(summary).to.include('按需加载 1 条')
            expect(summary).to.include('规则已截断')
            expect(summary).to.include('`AGENTS.md`')
            expect(summary).to.include('cccccccc')
            expect(summary).to.include('2.0KB')
            expect(summary).to.include('mode=excerpt')
            expect(summary).to.include('status=loaded, truncated')
            expect(summary).to.include('`missing.md`')
            expect(summary).to.include('sha256: missing')
            expect(summary).to.include('`agent_tools`')
            expect(summary).to.include('工具 3 次')
            expect(summary).to.include('1.1KB')
            expect(summary).to.include('预算已耗尽')
            expect(summary).to.include('存在截断')
            expect(summary).to.include(
                '工具轨迹摘要：read×2, grep×1；累计 1224 字节；拒绝 1 次；预算耗尽 1 次'
            )
            expect(summary).to.include(
                '覆盖范围：审查 1 个文件；跳过/忽略 2 个文件（ignored=2）'
            )
            expect(summary).to.include('需人工确认：2 项')
            expect(summary).to.include('AI 审查部分未完成：1 项错误（timeout）')
            expect(summary).to.include('不代表其余代码无风险')
            expect(summary).to.include(`> ${HUMAN_DECISION_NOTICE}`)
            expect(summary).to.include('<!-- ai-review-key: run-key-1 -->')
        })

        it('renders unavailable notice, no-knowledge fallback and no-findings highest risk', () => {
            const run = makeRun({
                status: 'unavailable',
                findings: [],
                knowledgeRefs: [],
                errors: [
                    {
                        category: 'model_unavailable',
                        message: 'model down',
                        file: 'src/Pay/Notify.php'
                    }
                ],
                changedFiles: [
                    makeChangedFile({fileName: 'a.php', ignored: true})
                ]
            })
            const report = buildReport(run)
            const summary = renderGlobalSummary(report)
            expect(summary).to.include('最高风险建议：无')
            expect(summary).to.include('业务知识：未加载')
            expect(summary).to.include('工具轨迹摘要：无工具调用')
            expect(summary).to.include('- 跳过/忽略：1 个文件（ignored=1）')
            expect(summary).to.include(
                'AI 审查未完成/服务不可用：model_unavailable'
            )
            expect(summary).to.include('不包含任何“审查通过/无风险”结论')
            expect(summary).to.not.include('<!-- ai-review-key:')
        })
    })

    describe('renderInlineComment', () => {
        it('renders advisory comment with all required fields and human decision notice', () => {
            const finding = makeFinding({
                id: 'finding-abc',
                evidence: 'code `tick`',
                uncertainty: '上下文不完整',
                confidence: 'high'
            })
            const comment = renderInlineComment(finding, {runKey: 'key-1'})
            expect(comment).to.include(
                '**[AI建议 · 高危资金风险]** `PAY-CB-001`'
            )
            expect(comment).to.include('**问题：** 回调处理直接以通知状态作为支付成功依据')
            expect(comment).to.include(
                '**规范条款：** 支付开发规范_精简版_V1.0.md V1.0 · 回调处理'
            )
            expect(comment).to.include('**证据：** `code \\`tick\\``')
            expect(comment).to.include('**原因：** 回调可能伪造、延迟或丢失')
            expect(comment).to.include('**修复建议：** 回调仅作为触发，先调用渠道查询接口确认')
            expect(comment).to.include('**置信度：** 高')
            expect(comment).to.include('**需人工确认：** 上下文不完整')
            expect(comment).to.include('本评论为 AI 建议，最终是否采纳与合并由人工评审人决定')
            expect(comment).to.include('<!-- ai-review-key: key-1 -->')
            expect(comment).to.not.include('自动批准')
            expect(comment).to.not.include('自动通过')

            const defaultKeyComment = renderInlineComment(
                makeFinding({
                    id: 'finding-abc',
                    evidence: undefined,
                    uncertainty: undefined,
                    confidence: undefined
                })
            )
            expect(defaultKeyComment).to.not.include('**证据：**')
            expect(defaultKeyComment).to.include('**置信度：** 未提供')
            expect(defaultKeyComment).to.include('**需人工确认：** 无')
            expect(defaultKeyComment).to.include(
                '<!-- ai-review-key: finding-abc -->'
            )
        })
    })

    describe('renderMarkdownReport / renderJsonReport / serializeCommentKey', () => {
        it('renders findings detail and skipped explanation', () => {
            const report = buildReport(
                makeRun({
                    findings: [makeFinding({id: 'f1'})],
                    status: 'completed'
                }),
                {skippedFiles: [], reviewedFileCount: 1}
            )
            const markdown = renderMarkdownReport(report, {
                runKey: 'mk-1',
                reviewedFileCount: 1
            })
            expect(markdown).to.include('## 发现详情（AI 建议）')
            expect(markdown).to.include(
                '### src/Pay/Notify.php:8 `PAY-CB-001`'
            )
            expect(markdown).to.include('<!-- ai-review-key: mk-1 -->')
            expect(markdown).to.include('本评论为 AI 建议')
            expect(markdown).to.not.include('## 跳过说明')

            const skippedReport = buildReport(
                makeRun({
                    status: 'skipped',
                    findings: [],
                    skipReason: 'no_candidate'
                })
            )
            const skippedMarkdown = renderMarkdownReport(skippedReport)
            expect(skippedMarkdown).to.include('## 跳过说明')
            expect(skippedMarkdown).to.include(
                '不调用模型进行审查'
            )
            expect(skippedMarkdown).to.not.include('## 发现详情')
        })

        it('renders JSON that round-trips to the report', () => {
            const report = buildReport(
                makeRun({findings: [makeFinding({id: 'f1'})]})
            )
            const json = renderJsonReport(report)
            const {reviewedFileCount: _reviewed, ...expected} = report
            expect(JSON.parse(json)).to.deep.equal(expected)
            expect(json).to.include('\n  "runId": "local-45-1"')
        })

        it('serializes comment keys from strings or findings', () => {
            expect(serializeCommentKey('raw-key')).to.equal('raw-key')
            expect(serializeCommentKey(makeFinding({id: 'finding-42'}))).to.equal(
                'finding-42'
            )
        })
    })
})
