import {expect} from 'chai'
import codeReview, {
    extractCommentKeys,
    runReviewOnChangedFiles
} from '../src/code_review'
import {
    parseUnifiedDiffToChangedFiles,
    splitUnifiedDiffSections
} from '../src/code_review_patch'
import {LlmChat, LlmChatOptions, parseReviewFindingsContent} from '../src/llm_chat'
import {IParams, parseParams} from '../src/params'
import {loadEmbeddedPacks} from '../src/prompt_pack'
import {createLocalRepoProvider, RepoFileProvider} from '../src/repo_provider'
import type {ChangedFile, MrInfo} from '../src/types'
import {isStepError} from '../src/util/errors'
import {setDefaultLogSink} from '../src/util/logger'
import {
    loadCodeupMock,
    loadDiffFixture,
    loadLlmMock,
    readFixtureText,
    REPO_FIXTURE_DIR
} from './helpers/fixtures'
import {
    CodeupMockHandle,
    createChatCompletionResponse,
    createMockOpenAI,
    createMockOpenAIFromFixtures,
    createOpenAIError,
    installCodeupMock
} from './helpers/mocks'

const silentSink = {
    info(): void {
        // no-op
    },
    warning(): void {
        // no-op
    },
    error(): void {
        // no-op
    },
    debug(): void {
        // no-op
    }
}

function mockSource(): any {
    return {
        type: 'codeup',
        name: 'mock-repo',
        data: {
            codeupMrLocalId: 45,
            projectId: 10001,
            repo: 'https://codeup.aliyun.com/mock-org/mock-repo.git'
        }
    }
}

function makeParams(overrides: Partial<IParams> = {}): IParams {
    const params = parseParams({} as NodeJS.ProcessEnv)
    params.yunxiaoToken = 'mock-token'
    params.orgId = 'mock-org'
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

function makeMrInfo(overrides: Partial<MrInfo> = {}): MrInfo {
    return {
        orgId: 'mock-org',
        repoId: 10001,
        repoUrl: 'https://codeup.aliyun.com/mock-org/mock-repo.git',
        mrLocalId: 45,
        sourceBranch: 'feature/payment-callback',
        targetBranch: 'main',
        fromCommitId: 'basecommit000001',
        toCommitId: 'headcommit000045',
        fromPatchSetId: 'patch-base-001',
        toPatchSetId: 'patch-head-002',
        ...overrides
    }
}

function makeLlmChat(
    openaiClient: any,
    options: Partial<LlmChatOptions> = {}
): LlmChat {
    return new LlmChat({
        apiKey: 'test-key',
        modelName: 'deepseek-v3',
        openaiClient,
        sleep: async () => undefined,
        retryBaseDelayMs: 1,
        maxRetries: 2,
        ...options
    })
}

function fixtureProvider(): RepoFileProvider {
    return createLocalRepoProvider(REPO_FIXTURE_DIR)
}

function fixtureConfigText(): string {
    return readFixtureText('repo/.aliyun/code/code_review.yaml')
}

function compareFromDiffFixture(
    name: string,
    onlyFiles?: string[]
): {committerName: string; diffs: any[]} {
    const sections = splitUnifiedDiffSections(loadDiffFixture(name)).filter(
        section => {
            if (!onlyFiles) {
                return true
            }
            const match = section.match(/^diff --git a\/(\S+) b\/(\S+)/m)
            return match ? onlyFiles.includes(match[2]) : false
        }
    )
    const diffs = sections.map(diff => {
        const match = diff.match(/^diff --git a\/(\S+) b\/(\S+)/m)
        return {
            oldPath: match?.[1] ?? '',
            newPath: match?.[2] ?? '',
            deletedFile: /^deleted file mode/m.test(diff),
            binary: /^Binary files/m.test(diff),
            diff
        }
    })
    return {committerName: 'dev-tester', diffs}
}

function createCommentRequests(mock: CodeupMockHandle): any[] {
    return mock.requests.filter(
        request => mock.routeOf(request) === 'createComment'
    )
}

function inlineCommentRequests(mock: CodeupMockHandle): any[] {
    return createCommentRequests(mock).filter(
        request => request.data?.comment_type === 'INLINE_COMMENT'
    )
}

function globalCommentRequests(mock: CodeupMockHandle): any[] {
    return createCommentRequests(mock).filter(
        request => request.data?.comment_type === 'GLOBAL_COMMENT'
    )
}

async function withCodeupMock<T>(
    options: Parameters<typeof installCodeupMock>[0],
    fn: (mock: CodeupMockHandle) => Promise<T>
): Promise<T> {
    const mock = installCodeupMock(options)
    try {
        return await fn(mock)
    } finally {
        mock.restore()
    }
}

function captureError(fn: () => unknown): any {
    try {
        fn()
    } catch (error) {
        return error
    }
    throw new Error('Expected function to throw')
}

describe('code_review', () => {
    beforeEach(() => {
        setDefaultLogSink(silentSink)
    })

    afterEach(() => {
        setDefaultLogSink(null)
    })

    describe('orchestrator', () => {
        it('runs a positive payment high-risk MR end-to-end and posts advisory comments', async () => {
            await withCodeupMock({}, async mock => {
                const params = makeParams()
                const openai = createMockOpenAIFromFixtures(['findings.valid'])
                const result = await codeReview(params, {
                    source: mockSource(),
                    repoProvider: fixtureProvider(),
                    llmChat: makeLlmChat(openai),
                    sleep: async () => undefined,
                    now: () => new Date('2026-12-24T00:00:00.000Z')
                })

                expect(result.run.status).to.equal('completed')
                expect(result.report.status).to.equal('completed')
                expect(result.shouldFailStep).to.equal(false)
                expect(result.reviewedFileCount).to.equal(1)
                expect(result.report.findings).to.have.length(2)
                expect(result.report.countsByRisk).to.deep.equal({
                    high: 1,
                    medium: 1,
                    low: 0,
                    info: 0
                })
                expect(result.report.highestRisk).to.equal('high')
                expect(
                    result.report.findings.every(
                        finding =>
                            finding.aiAdvisory === true &&
                            finding.humanDecision === 'pending' &&
                            finding.origin === 'introduced'
                    )
                ).to.equal(true)
                expect(result.report.packVersions).to.have.length(1)
                expect(result.report.packVersions[0].id).to.equal('payment')
                expect(result.run.configRefs).to.have.length(1)
                expect(result.run.configRefs[0].path).to.equal(
                    '.aliyun/code/code_review.yaml'
                )
                expect(result.report.humanDecisionNotice).to.include('AI 建议')
                expect(result.report.mrUrl).to.equal(
                    'https://codeup.aliyun.com/mock-org/mock-repo/change/45'
                )
                expect(openai.calls).to.have.length(1)
                expect(result.postedCommentKeys).to.have.length(3)

                const inline = inlineCommentRequests(mock)
                const global = globalCommentRequests(mock)
                expect(inline).to.have.length(2)
                expect(global).to.have.length(1)
                expect(inline[0].data.content).to.include(
                    '[AI建议 · 高危资金风险]'
                )
                expect(inline[0].data.content).to.include('<!-- ai-review-key:')
                expect(inline[0].data.content).to.include(
                    '本评论为 AI 建议'
                )
                expect(global[0].data.content).to.include(
                    'AI 支付规范审查报告'
                )
                expect(global[0].data.content).to.include(
                    '<!-- ai-review-key:'
                )
            })
        })

        it('skips a non-payment MR without calling the model or posting comments', async () => {
            await withCodeupMock(
                {
                    responses: {
                        compare: compareFromDiffFixture('non-payment')
                    }
                },
                async mock => {
                    const params = makeParams()
                    const openai = createMockOpenAI(async () => {
                        throw new Error('LLM should not be called')
                    })
                    const result = await codeReview(params, {
                        source: mockSource(),
                        repoProvider: fixtureProvider(),
                        llmChat: makeLlmChat(openai),
                        sleep: async () => undefined,
                        now: () => new Date('2026-12-24T00:00:00.000Z')
                    })

                    expect(result.run.status).to.equal('skipped')
                    expect(result.run.skipReason).to.equal('no_candidate')
                    expect(result.report.status).to.equal('skipped')
                    expect(result.reviewedFileCount).to.equal(0)
                    expect(result.postedCommentKeys).to.deep.equal([])
                    expect(result.shouldFailStep).to.equal(false)
                    expect(createCommentRequests(mock)).to.have.length(0)
                    expect(openai.calls).to.have.length(0)
                    expect(
                        result.skippedFiles.reduce(
                            (sum, item) => sum + item.count,
                            0
                        )
                    ).to.equal(4)
                }
            )
        })

        it('marks an all-ignored change set as skipped with all_ignored reason', async () => {
            await withCodeupMock(
                {
                    responses: {
                        compare: compareFromDiffFixture('ignored-files', [
                            'vendor/ignored.php'
                        ])
                    }
                },
                async mock => {
                    const params = makeParams()
                    const openai = createMockOpenAIFromFixtures([
                        'findings.valid'
                    ])
                    const result = await codeReview(params, {
                        source: mockSource(),
                        repoProvider: fixtureProvider(),
                        llmChat: makeLlmChat(openai),
                        sleep: async () => undefined
                    })

                    expect(result.run.status).to.equal('skipped')
                    expect(result.run.skipReason).to.equal('all_ignored')
                    expect(result.report.status).to.equal('skipped')
                    expect(result.skippedFiles).to.deep.equal([
                        {reason: 'ignored', count: 1}
                    ])
                    expect(result.postedCommentKeys).to.deep.equal([])
                    expect(createCommentRequests(mock)).to.have.length(0)
                    expect(openai.calls).to.have.length(0)
                }
            )
        })

        it('filters pre-existing findings and turns the run into no_findings', async () => {
            await withCodeupMock(
                {
                    responses: {
                        compare: compareFromDiffFixture('pre-existing')
                    }
                },
                async mock => {
                    const params = makeParams()
                    const openai = createMockOpenAIFromFixtures([
                        'findings.valid'
                    ])
                    const result = await codeReview(params, {
                        source: mockSource(),
                        repoProvider: fixtureProvider(),
                        llmChat: makeLlmChat(openai),
                        sleep: async () => undefined
                    })

                    expect(openai.calls).to.have.length(1)
                    expect(result.run.status).to.equal('no_findings')
                    expect(result.report.status).to.equal('no_findings')
                    expect(result.report.findings).to.have.length(0)
                    expect(result.report.countsByRisk).to.deep.equal({
                        high: 0,
                        medium: 0,
                        low: 0,
                        info: 0
                    })
                    expect(inlineCommentRequests(mock)).to.have.length(0)
                    expect(globalCommentRequests(mock)).to.have.length(1)
                    expect(result.postedCommentKeys).to.have.length(1)
                }
            )
        })

        it('handles a non-JSON response as unavailable with a recorded non_json error', async () => {
            await withCodeupMock({}, async mock => {
                const params = makeParams()
                const openai = createMockOpenAIFromFixtures(['non-json'])
                const result = await codeReview(params, {
                    source: mockSource(),
                    repoProvider: fixtureProvider(),
                    llmChat: makeLlmChat(openai, {maxRetries: 0}),
                    sleep: async () => undefined
                })

                expect(result.run.status).to.equal('unavailable')
                expect(result.report.status).to.equal('unavailable')
                expect(result.run.errors).to.have.length(1)
                expect(result.run.errors[0].category).to.equal('non_json')
                expect(result.run.errors[0].file).to.equal(
                    'src/Pay/Notify.php'
                )
                expect(result.report.partialErrors).to.have.length(1)
                expect(result.report.partialErrors[0].category).to.equal(
                    'non_json'
                )
                expect(result.report.findings).to.have.length(0)
                expect(result.shouldFailStep).to.equal(false)
                expect(inlineCommentRequests(mock)).to.have.length(0)
                const global = globalCommentRequests(mock)
                expect(global).to.have.length(1)
                expect(global[0].data.content).to.include('服务不可用')
                expect(global[0].data.content).to.include('non_json')
            })
        })

        it('maps mixed LLM success and parse failure to partial with partial errors', async () => {
            await withCodeupMock(
                {
                    responses: {
                        compare: compareFromDiffFixture('payment-high-risk')
                    }
                },
                async mock => {
                    const params = makeParams({concurrency: 1})
                    const openai = createMockOpenAIFromFixtures([
                        'findings.valid',
                        'non-json',
                        'no-findings'
                    ])
                    const result = await codeReview(params, {
                        source: mockSource(),
                        repoProvider: fixtureProvider(),
                        llmChat: makeLlmChat(openai, {maxRetries: 0}),
                        sleep: async () => undefined
                    })

                    expect(openai.calls).to.have.length(3)
                    expect(result.run.status).to.equal('partial')
                    expect(result.report.status).to.equal('partial')
                    expect(result.run.errors).to.have.length(1)
                    expect(result.run.errors[0].category).to.equal('non_json')
                    expect(result.run.errors[0].file).to.equal(
                        'src/Pay/RefundService.php'
                    )
                    expect(result.report.findings).to.have.length(2)
                    expect(result.report.partialErrors).to.have.length(1)
                    expect(inlineCommentRequests(mock)).to.have.length(2)
                    const global = globalCommentRequests(mock)
                    expect(global).to.have.length(1)
                    expect(global[0].data.content).to.include(
                        'AI 审查部分未完成'
                    )
                }
            )
        })

        it('retries rate limit failures with backoff and reports unavailable', async () => {
            await withCodeupMock({}, async mock => {
                const params = makeParams()
                const openai = createMockOpenAIFromFixtures(['rate-limit'])
                const delays: number[] = []
                const result = await codeReview(params, {
                    source: mockSource(),
                    repoProvider: fixtureProvider(),
                    llmChat: makeLlmChat(openai, {
                        maxRetries: 2,
                        retryBaseDelayMs: 10,
                        sleep: async ms => {
                            delays.push(ms)
                        }
                    }),
                    sleep: async () => undefined
                })

                expect(openai.calls).to.have.length(3)
                expect(delays).to.deep.equal([10, 20])
                expect(result.run.status).to.equal('unavailable')
                expect(result.report.status).to.equal('unavailable')
                expect(result.run.errors[0].category).to.equal('rate_limit')
                expect(result.report.findings).to.have.length(0)
                expect(result.shouldFailStep).to.equal(false)
                expect(globalCommentRequests(mock)).to.have.length(1)
            })
        })

        it('retries timeout failures with backoff and reports unavailable', async () => {
            await withCodeupMock({}, async () => {
                const params = makeParams()
                const openai = createMockOpenAIFromFixtures(['timeout'])
                const delays: number[] = []
                const result = await codeReview(params, {
                    source: mockSource(),
                    repoProvider: fixtureProvider(),
                    llmChat: makeLlmChat(openai, {
                        maxRetries: 1,
                        retryBaseDelayMs: 25,
                        sleep: async ms => {
                            delays.push(ms)
                        }
                    }),
                    sleep: async () => undefined
                })

                expect(openai.calls).to.have.length(2)
                expect(delays).to.deep.equal([25])
                expect(result.run.status).to.equal('unavailable')
                expect(result.report.status).to.equal('unavailable')
                expect(result.run.errors[0].category).to.equal('timeout')
            })
        })

        it('marks unavailable model as unavailable (never silently pass) for both infraFailureMode values', async () => {
            for (const mode of ['mark_unavailable', 'fail_step'] as const) {
                await withCodeupMock({}, async mock => {
                    const params = makeParams({infraFailureMode: mode})
                    const openai = createMockOpenAIFromFixtures(['unavailable'])
                    const result = await codeReview(params, {
                        source: mockSource(),
                        repoProvider: fixtureProvider(),
                        llmChat: makeLlmChat(openai, {maxRetries: 0}),
                        sleep: async () => undefined
                    })

                    expect(result.run.status).to.equal('unavailable')
                    expect(result.report.status).to.equal('unavailable')
                    expect(result.run.errors[0].category).to.equal(
                        'model_unavailable'
                    )
                    expect(result.report.findings).to.have.length(0)
                    expect(result.config.infraFailureMode).to.equal(mode)
                    expect(result.shouldFailStep).to.equal(mode === 'fail_step')
                    const global = globalCommentRequests(mock)
                    expect(global).to.have.length(1)
                    expect(global[0].data.content).to.include('服务不可用')
                })
            }
        })

        it('maps Codeup diff failure to unavailable and applies infraFailureMode exit behavior', async () => {
            for (const mode of ['mark_unavailable', 'fail_step'] as const) {
                await withCodeupMock(
                    {
                        errors: {
                            diffPatches: {
                                status: 500,
                                body: loadCodeupMock('error-server')
                            }
                        }
                    },
                    async mock => {
                        const params = makeParams({infraFailureMode: mode})
                        const openai = createMockOpenAIFromFixtures([
                            'findings.valid'
                        ])
                        const result = await codeReview(params, {
                            source: mockSource(),
                            repoProvider: fixtureProvider(),
                            llmChat: makeLlmChat(openai),
                            sleep: async () => undefined
                        })

                        expect(result.run.status).to.equal('unavailable')
                        expect(result.report.status).to.equal('unavailable')
                        expect(result.run.errors[0].category).to.equal(
                            'codeup_api'
                        )
                        expect(result.config.infraFailureMode).to.equal(mode)
                        expect(result.shouldFailStep).to.equal(
                            mode === 'fail_step'
                        )
                        expect(
                            mock.requests.filter(
                                request =>
                                    mock.routeOf(request) === 'compare'
                            )
                        ).to.have.length(0)
                        expect(openai.calls).to.have.length(0)
                    }
                )
            }
        })

        it('records comment creation failure and downgrades completed run to partial', async () => {
            await withCodeupMock(
                {
                    errors: {
                        createComment: {
                            status: 403,
                            body: loadCodeupMock('error-forbidden')
                        }
                    }
                },
                async mock => {
                    const params = makeParams()
                    const openai = createMockOpenAIFromFixtures([
                        'findings.valid'
                    ])
                    const result = await codeReview(params, {
                        source: mockSource(),
                        repoProvider: fixtureProvider(),
                        llmChat: makeLlmChat(openai),
                        sleep: async () => undefined
                    })

                    expect(result.run.status).to.equal('partial')
                    expect(result.report.status).to.equal('partial')
                    expect(result.run.errors).to.have.length(3)
                    expect(
                        result.run.errors.every(
                            error => error.category === 'codeup_permission'
                        )
                    ).to.equal(true)
                    expect(result.postedCommentKeys).to.deep.equal([])
                    expect(createCommentRequests(mock)).to.have.length(3)
                    expect(result.report.findings).to.have.length(2)
                    expect(result.shouldFailStep).to.equal(false)
                }
            )
        })

        it('dedupes inline and summary comments against existing comments', async () => {
            await withCodeupMock({}, async mock => {
                const params = makeParams()
                const runOnce = async () =>
                    codeReview(params, {
                        source: mockSource(),
                        repoProvider: fixtureProvider(),
                        llmChat: makeLlmChat(
                            createMockOpenAIFromFixtures(['findings.valid'])
                        ),
                        sleep: async () => undefined
                    })

                const first = await runOnce()
                expect(first.postedCommentKeys).to.have.length(3)
                expect(createCommentRequests(mock)).to.have.length(3)
                const listCommentRequests = mock.requests.filter(
                    request => request.url.includes('/comments/list')
                )
                expect(listCommentRequests.length).to.be.greaterThan(0)
                expect(
                    listCommentRequests.every(
                        request => request.method === 'post'
                    )
                ).to.equal(true)

                mock.setResponse('commentsList', {
                    result: first.postedCommentKeys.map((key, index) => ({
                        id: index + 1,
                        comment_type: 'GLOBAL_COMMENT',
                        content: `<!-- ai-review-key: ${key} -->`,
                        draft: false
                    })),
                    total: first.postedCommentKeys.length
                })

                const second = await runOnce()
                expect(second.report.findings).to.have.length(2)
                expect(second.postedCommentKeys).to.deep.equal([])
                expect(createCommentRequests(mock)).to.have.length(3)
            })
        })

        it('skips when source is not an MR', async () => {
            const params = makeParams()
            const result = await codeReview(params, {
                source: null,
                llmChat: makeLlmChat(createMockOpenAIFromFixtures(['no-findings'])),
                sleep: async () => undefined
            })
            expect(result.run.status).to.equal('skipped')
            expect(result.run.skipReason).to.equal('not_merge_request')
            expect(result.report.status).to.equal('skipped')
            expect(result.shouldFailStep).to.equal(false)
        })
    })

    describe('runReviewOnChangedFiles', () => {
        it('filters or includes pre-existing findings according to config', async () => {
            const changedFiles = parseUnifiedDiffToChangedFiles(
                loadDiffFixture('pre-existing')
            )
            const configText = fixtureConfigText()
            const provider = fixtureProvider()
            const mr = makeMrInfo()

            const excluded = await runReviewOnChangedFiles({
                params: makeParams({includePreexisting: false}),
                mr,
                triggerType: 'merge_request',
                changedFiles,
                provider,
                configText,
                llmChat: makeLlmChat(
                    createMockOpenAIFromFixtures(['findings.valid'])
                )
            })
            expect(excluded.config.includePreexisting).to.equal(false)
            expect(excluded.run.status).to.equal('no_findings')
            expect(excluded.report.findings).to.have.length(0)
            expect(
                excluded.warnings.some(warning =>
                    warning.includes('存量历史问题')
                )
            ).to.equal(true)
            expect(excluded.reviewedFileCount).to.equal(1)
            expect(excluded.configRefs).to.have.length(1)
            expect(excluded.configRefs[0].path).to.equal(
                '.aliyun/code/code_review.yaml'
            )
            expect(excluded.skippedFiles).to.deep.equal([])

            const included = await runReviewOnChangedFiles({
                params: makeParams({includePreexisting: true}),
                mr,
                triggerType: 'merge_request',
                changedFiles,
                provider,
                configText,
                llmChat: makeLlmChat(
                    createMockOpenAIFromFixtures(['findings.valid'])
                )
            })
            expect(included.config.includePreexisting).to.equal(true)
            expect(included.run.status).to.equal('completed')
            expect(included.report.findings).to.have.length(2)
            expect(
                included.report.findings.every(
                    finding => finding.origin === 'pre_existing'
                )
            ).to.equal(true)
            expect(
                included.warnings.some(warning =>
                    warning.includes('存量历史问题')
                )
            ).to.equal(false)
        })

        it('reviews only triggered files and reports skipped file summaries', async () => {
            const changedFiles = parseUnifiedDiffToChangedFiles(
                loadDiffFixture('payment-mixed')
            )
            const result = await runReviewOnChangedFiles({
                params: makeParams(),
                mr: makeMrInfo(),
                triggerType: 'merge_request',
                changedFiles,
                provider: fixtureProvider(),
                configText: fixtureConfigText(),
                llmChat: makeLlmChat(
                    createMockOpenAIFromFixtures(['findings.valid'])
                )
            })

            expect(result.run.status).to.equal('completed')
            expect(result.reviewedFileCount).to.equal(1)
            const skippedMap = new Map(
                result.skippedFiles.map(item => [item.reason, item.count])
            )
            expect(skippedMap.get('ignored')).to.equal(2)
            expect(skippedMap.get('no_trigger')).to.equal(2)
            expect(result.report.findings).to.have.length(2)
            expect(result.report.findings[0].file).to.equal(
                'src/Pay/Notify.php'
            )
        })
    })

    describe('comment key extraction', () => {
        it('extracts plain and HTML-escaped keys from comments', () => {
            const keys = extractCommentKeys([
                {content: '&lt;!-- ai-review-key: key-a --&gt;'},
                {content: '<!-- ai-review-key: key-b -->'},
                {content: 'no marker here'},
                {}
            ])
            expect(Array.from(keys).sort()).to.deep.equal(['key-a', 'key-b'])
        })
    })

    describe('LlmChat', () => {
        it('calls an OpenAI-compatible chat completion and parses review findings', async () => {
            const openai = createMockOpenAI(() =>
                loadLlmMock('findings.valid')
            )
            const llm = new LlmChat({
                apiKey: 'test-key',
                modelName: 'custom-model',
                temperature: 0.3,
                openaiClient: openai,
                maxRetries: 0,
                sleep: async () => undefined
            })
            const result = await llm.reviewFile({
                systemPrompt: 'system prompt',
                userPrompt: 'user prompt',
                filePath: 'src/Pay/Notify.php',
                contextMode: 'single_shot'
            })

            expect(result.status).to.equal('findings')
            expect(result.findings).to.have.length(2)
            expect(result.contextModeUsed).to.equal('single_shot')
            expect(openai.calls).to.have.length(1)
            const request = openai.calls[0]
            expect(request.model).to.equal('custom-model')
            expect(request.temperature).to.equal(0.3)
            expect(request.top_p).to.equal(0.2)
            expect(request.messages).to.deep.equal([
                {role: 'system', content: 'system prompt'},
                {role: 'user', content: 'user prompt'}
            ])
            expect(request).to.not.have.property('tools')
        })

        it('retries rate limit errors with exponential backoff', async () => {
            const openai = createMockOpenAIFromFixtures(['rate-limit'])
            const delays: number[] = []
            const llm = new LlmChat({
                apiKey: 'test-key',
                modelName: 'deepseek-v3',
                openaiClient: openai,
                maxRetries: 2,
                retryBaseDelayMs: 10,
                sleep: async ms => {
                    delays.push(ms)
                }
            })
            const result = await llm.reviewFile({
                systemPrompt: 's',
                userPrompt: 'u',
                filePath: 'a.php',
                contextMode: 'single_shot'
            })

            expect(result.status).to.equal('unavailable')
            expect(result.error?.category).to.equal('rate_limit')
            expect(openai.calls).to.have.length(3)
            expect(delays).to.deep.equal([10, 20])
        })

        it('retries timeout errors with exponential backoff', async () => {
            const openai = createMockOpenAIFromFixtures(['timeout'])
            const delays: number[] = []
            const llm = new LlmChat({
                apiKey: 'test-key',
                modelName: 'deepseek-v3',
                openaiClient: openai,
                maxRetries: 2,
                retryBaseDelayMs: 25,
                sleep: async ms => {
                    delays.push(ms)
                }
            })
            const result = await llm.reviewFile({
                systemPrompt: 's',
                userPrompt: 'u',
                filePath: 'a.php',
                contextMode: 'single_shot'
            })

            expect(result.status).to.equal('unavailable')
            expect(result.error?.category).to.equal('timeout')
            expect(openai.calls).to.have.length(3)
            expect(delays).to.deep.equal([25, 50])
        })

        it('executes a tool calling loop and returns final findings', async () => {
            const openai = createMockOpenAI((_params, callIndex) => {
                if (callIndex === 0) {
                    return createChatCompletionResponse('', {
                        toolCalls: [
                            {
                                id: 'call_1',
                                type: 'function',
                                function: {
                                    name: 'read',
                                    arguments: JSON.stringify({
                                        path: 'src/Pay/Notify.php'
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
                                summary: 's',
                                reason: 'r',
                                suggestion: 'g'
                            }
                        ]
                    })
                )
            })
            const llm = makeLlmChat(openai, {maxRetries: 0})
            const executorCalls: Array<{
                name: string
                args: Record<string, unknown>
            }> = []
            const result = await llm.reviewFile({
                systemPrompt: 's',
                userPrompt: 'u',
                filePath: 'src/Pay/Notify.php',
                contextMode: 'auto',
                tools: [
                    {
                        type: 'function',
                        function: {name: 'read'}
                    }
                ],
                toolExecutor: async (name, args) => {
                    executorCalls.push({name, args})
                    return '1: file content'
                }
            })

            expect(result.status).to.equal('findings')
            expect(result.contextModeUsed).to.equal('agent_tools')
            expect(result.toolCalls).to.equal(1)
            expect(result.findings).to.have.length(1)
            expect(executorCalls).to.deep.equal([
                {name: 'read', args: {path: 'src/Pay/Notify.php'}}
            ])
            expect(openai.calls).to.have.length(2)
            expect(openai.calls[0].tools).to.have.length(1)
            expect(openai.calls[0].tool_choice).to.equal('auto')
            const secondMessages = openai.calls[1].messages as any[]
            const assistantMessage = secondMessages.find(
                message => message.role === 'assistant'
            )
            expect(assistantMessage.tool_calls).to.have.length(1)
            const toolMessage = secondMessages.find(
                message => message.role === 'tool'
            )
            expect(toolMessage).to.deep.equal({
                role: 'tool',
                tool_call_id: 'call_1',
                content: '1: file content'
            })
        })

        it('automatically falls back to single shot when model does not support tools', async () => {
            const openai = createMockOpenAI((_params, callIndex) => {
                if (callIndex === 0) {
                    throw createOpenAIError(400, {
                        error: {
                            message: 'tools are not supported by this model',
                            type: 'invalid_request_error',
                            code: 'unsupported_tools'
                        }
                    })
                }
                return createChatCompletionResponse(
                    JSON.stringify({findings: []})
                )
            })
            const llm = makeLlmChat(openai, {maxRetries: 0})
            const result = await llm.reviewFile({
                systemPrompt: 's',
                userPrompt: 'u',
                filePath: 'a.php',
                contextMode: 'auto',
                tools: [
                    {
                        type: 'function',
                        function: {name: 'read'}
                    }
                ],
                toolExecutor: async () => 'content'
            })

            expect(result.status).to.equal('no_findings')
            expect(result.contextModeUsed).to.equal('fallback_no_tools')
            expect(openai.calls).to.have.length(2)
            expect(openai.calls[0]).to.have.property('tools')
            expect(openai.calls[1]).to.not.have.property('tools')
        })

        it('parses review-finding/v1 JSON payloads and rejects invalid payloads', () => {
            expect(
                parseReviewFindingsContent(JSON.stringify([{ruleId: 'A'}]))
            ).to.deep.equal([{ruleId: 'A'}])
            expect(
                parseReviewFindingsContent(
                    '```json\n{"findings":[{"ruleId":"B"}]}\n```'
                )
            ).to.deep.equal([{ruleId: 'B'}])
            expect(parseReviewFindingsContent('{"findings":[]}')).to.deep.equal(
                []
            )

            for (const invalid of ['', 'not json at all', '{"foo":1}']) {
                const error = captureError(() =>
                    parseReviewFindingsContent(invalid)
                )
                expect(isStepError(error)).to.equal(true)
                expect(error.category).to.equal('non_json')
            }
        })

        it('distinguishes unavailable, parse failure and no findings results', async () => {
            const runFixture = async (
                name: string,
                options: Partial<LlmChatOptions> = {}
            ) => {
                const openai = createMockOpenAIFromFixtures([name])
                const llm = makeLlmChat(openai, {
                    maxRetries: 0,
                    ...options
                })
                const result = await llm.reviewFile({
                    systemPrompt: 's',
                    userPrompt: 'u',
                    filePath: 'a.php',
                    contextMode: 'single_shot'
                })
                return {result, openai}
            }

            const findingsRun = await runFixture('findings.valid')
            expect(findingsRun.result.status).to.equal('findings')
            expect(findingsRun.result.findings).to.have.length(2)
            expect(findingsRun.result.error).to.equal(undefined)

            const noFindingsRun = await runFixture('no-findings')
            expect(noFindingsRun.result.status).to.equal('no_findings')
            expect(noFindingsRun.result.findings).to.deep.equal([])
            expect(noFindingsRun.result.error).to.equal(undefined)

            const nonJsonRun = await runFixture('non-json')
            expect(nonJsonRun.result.status).to.equal('parse_error')
            expect(nonJsonRun.result.error?.category).to.equal('non_json')
            expect(nonJsonRun.result.rawContent).to.not.equal('')

            const unavailableRun = await runFixture('unavailable')
            expect(unavailableRun.result.status).to.equal('unavailable')
            expect(unavailableRun.result.error?.category).to.equal(
                'model_unavailable'
            )
            expect(unavailableRun.result.findings).to.deep.equal([])

            const noKeyLlm = new LlmChat({
                apiKey: '',
                modelName: 'deepseek-v3',
                maxRetries: 0,
                sleep: async () => undefined
            })
            const noKeyResult = await noKeyLlm.reviewFile({
                systemPrompt: 's',
                userPrompt: 'u',
                filePath: 'a.php',
                contextMode: 'single_shot'
            })
            expect(noKeyResult.status).to.equal('unavailable')
            expect(noKeyResult.error?.category).to.equal('model_unavailable')
            expect(noKeyResult.error?.message).to.include('API Key 未配置')
        })

        it('treats plain no-issue replies as no_findings', async () => {
            const openai = createMockOpenAI(() =>
                createChatCompletionResponse('没问题')
            )
            const llm = makeLlmChat(openai, {maxRetries: 0})
            const result = await llm.reviewFile({
                systemPrompt: 's',
                userPrompt: 'u',
                filePath: 'a.php',
                contextMode: 'single_shot'
            })
            expect(result.status).to.equal('no_findings')
            expect(result.findings).to.deep.equal([])
        })
    })
})
