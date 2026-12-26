import {expect} from 'chai'
import {
    DEFAULT_CONFIG_PATH,
    DEFAULT_DENY_PATHS,
    createDefaultReviewConfig,
    describeConfigSnapshot,
    resolveReviewConfig,
    sha256Hex
} from '../src/config'
import {parseRepoConfigYaml} from '../src/config'
import {parseParams} from '../src/params'
import type {IParams} from '../src/params'
import {isStepError} from '../src/util/errors'

function makeParams(overrides: Partial<IParams> = {}): IParams {
    return Object.assign(parseParams({}), overrides)
}

describe('config', () => {
    describe('parseRepoConfigYaml', () => {
        it('parses reviews.ignores, pack_instructions and path_instructions', () => {
            const parsed = parseRepoConfigYaml(
                [
                    'reviews:',
                    '  ignores:',
                    '    - "vendor/"',
                    '    - " !vendor/keep.php "',
                    '    - "   "',
                    '  pack_instructions:',
                    '    payment:',
                    '      strategy: prepend',
                    '      content: "pack level"',
                    '  path_instructions:',
                    '    - path: "**/*Payment.php"',
                    '      instructions:',
                    '        payment:',
                    '          strategy: replace',
                    '          content: "path level"'
                ].join('\n'),
                {enabledPacks: ['payment']}
            )
            expect(parsed.warnings).to.deep.equal([])
            expect(parsed.reviews.ignores).to.deep.equal([
                'vendor/',
                '!vendor/keep.php'
            ])
            expect(parsed.reviews.packInstructions.payment).to.include({
                packId: 'payment',
                strategy: 'prepend',
                content: 'pack level',
                source: 'pack_instructions'
            })
            expect(parsed.reviews.pathInstructions).to.have.length(1)
            const pathInstruction = parsed.reviews.pathInstructions[0]
            expect(pathInstruction.path).to.equal('**/*Payment.php')
            expect(pathInstruction.instructions.payment).to.include({
                packId: 'payment',
                strategy: 'replace',
                content: 'path level',
                source: 'path_instructions',
                path: '**/*Payment.php'
            })
        })

        it('accepts shorthand string pack instructions as append', () => {
            const parsed = parseRepoConfigYaml(
                [
                    'reviews:',
                    '  pack_instructions:',
                    '    payment: "just a string"'
                ].join('\n')
            )
            expect(parsed.reviews.packInstructions.payment).to.include({
                strategy: 'append',
                content: 'just a string',
                source: 'pack_instructions'
            })
        })

        it('rejects legacy top-level config formats explicitly', () => {
            const cases = [
                'ignores:\n  - "vendor/"',
                'path_instructions:\n  - path: "**/*.php"',
                'code_review:\n  reviews:\n    ignores: []',
                'reviews_legacy: {}'
            ]
            for (const yamlText of cases) {
                expect(() => parseRepoConfigYaml(yamlText)).to.throw(
                    /缺少 reviews 根结构，仅支持云效 reviews 格式/
                )
            }
            try {
                parseRepoConfigYaml('ignores:\n  - "vendor/"')
                expect.fail('expected throw')
            } catch (error) {
                expect(isStepError(error)).to.equal(true)
                expect((error as any).category).to.equal('config_error')
            }
        })

        it('rejects non-object root nodes', () => {
            expect(() => parseRepoConfigYaml('- a\n- b')).to.throw(
                /根节点必须是对象/
            )
            expect(() => parseRepoConfigYaml('just-a-string')).to.throw(
                /根节点必须是对象/
            )
            expect(() => parseRepoConfigYaml('reviews: []')).to.throw(
                /reviews 必须是对象/
            )
        })

        it('warns on unknown root and reviews fields', () => {
            const parsed = parseRepoConfigYaml(
                [
                    'extra_root: true',
                    'reviews:',
                    '  ignores: []',
                    '  unknown_section: 1',
                    '  path_instructions:',
                    '    - path: "**/*.php"',
                    '      extra_item_field: x',
                    '      instructions:',
                    '        payment: "ok"'
                ].join('\n')
            )
            expect(parsed.warnings).to.deep.include(
                '仓库规则配置忽略未知根字段: extra_root'
            )
            expect(parsed.warnings).to.deep.include(
                'reviews 存在未知字段（已忽略）: unknown_section'
            )
            expect(parsed.warnings).to.deep.include(
                'reviews.path_instructions[0] 存在未知字段（已忽略）: extra_item_field'
            )
        })

        it('warns and ignores instructions for packs that are not enabled', () => {
            const parsed = parseRepoConfigYaml(
                [
                    'reviews:',
                    '  pack_instructions:',
                    '    payment: "ok"',
                    '    privacy-security: "disabled pack"',
                    '  path_instructions:',
                    '    - path: "**/*.php"',
                    '      instructions:',
                    '        privacy-security: "ignored"'
                ].join('\n'),
                {enabledPacks: ['payment']}
            )
            expect(Object.keys(parsed.reviews.packInstructions)).to.deep.equal([
                'payment'
            ])
            expect(parsed.reviews.pathInstructions).to.deep.equal([])
            expect(parsed.warnings).to.deep.include(
                'reviews.pack_instructions.privacy-security 指定了未启用规则包，已忽略'
            )
            expect(parsed.warnings).to.deep.include(
                'reviews.path_instructions[0].instructions.privacy-security 指定了未启用规则包，已忽略'
            )
        })

        it('reports syntax errors with path context', () => {
            expect(() =>
                parseRepoConfigYaml('reviews: [', {
                    path: '.aliyun/code/code_review.yaml'
                })
            ).to.throw(/仓库规则配置 YAML 解析失败/)
            try {
                parseRepoConfigYaml('reviews: [', {path: 'custom.yaml'})
            } catch (error) {
                expect((error as Error).message).to.include('(custom.yaml)')
            }
        })

        it('reports structure errors for malformed fields', () => {
            const invalidCases: Array<[string, RegExp]> = [
                [
                    'reviews:\n  ignores: "vendor/"',
                    /reviews.ignores 必须是字符串数组/
                ],
                ['reviews:\n  ignores:\n    - 1', /reviews.ignores\[0\] 必须是字符串/],
                [
                    'reviews:\n  pack_instructions: []',
                    /reviews.pack_instructions 必须是对象/
                ],
                [
                    'reviews:\n  pack_instructions:\n    Bad_ID: "x"',
                    /非法规则包 ID: Bad_ID/
                ],
                [
                    'reviews:\n  pack_instructions:\n    payment:\n      strategy: prepend\n      content: ""',
                    /reviews.pack_instructions.payment.content 必须是非空字符串/
                ],
                [
                    'reviews:\n  pack_instructions:\n    payment:\n      strategy: bogus\n      content: "x"',
                    /strategy 必须是 prepend、append 或 replace/
                ],
                [
                    'reviews:\n  pack_instructions:\n    payment:\n      strategy: append\n      content: "x"\n      extra: 1',
                    /存在未知字段: extra/
                ],
                [
                    'reviews:\n  path_instructions: {}',
                    /reviews.path_instructions 必须是数组/
                ],
                [
                    'reviews:\n  path_instructions:\n    - "not-object"',
                    /reviews.path_instructions\[0\] 必须是对象/
                ],
                [
                    'reviews:\n  path_instructions:\n    - path: " "\n      instructions: {}',
                    /path 必须是非空 glob 字符串/
                ],
                [
                    'reviews:\n  path_instructions:\n    - path: "**/*.php"\n      instructions: []',
                    /instructions 必须是对象/
                ]
            ]
            for (const [yamlText, pattern] of invalidCases) {
                expect(() => parseRepoConfigYaml(yamlText)).to.throw(pattern)
            }
        })
    })

    describe('resolveReviewConfig', () => {
        it('returns defaults when params are empty', () => {
            const resolved = resolveReviewConfig(makeParams())
            const config = resolved.config
            expect(resolved.warnings).to.deep.equal([])
            expect(resolved.repoConfig).to.equal(undefined)
            expect(resolved.configRef).to.equal(undefined)
            expect(config.configPath).to.equal(DEFAULT_CONFIG_PATH)
            expect(config.enabledPacks).to.deep.equal(['payment'])
            expect(config.ignorePaths).to.deep.equal([])
            expect(config.packInstructions).to.deep.equal({})
            expect(config.pathInstructions).to.deep.equal([])
            expect(config.knowledgeDiscovery).to.equal(true)
            expect(config.includeDirectoryKnowledge).to.equal(true)
            expect(config.ruleDisclosure).to.deep.equal({
                maxInlineRules: 12,
                enableLoadRulesTool: true
            })
            expect(config.concurrency).to.equal(5)
            expect(config.contextMode).to.equal('auto')
            expect(config.infraFailureMode).to.equal('mark_unavailable')
            expect(config.modelName).to.equal('deepseek-v3')
            expect(config.aiBaseUrl).to.equal(
                'https://dashscope.aliyuncs.com/compatible-mode/v1'
            )
            expect(config.temperature).to.equal(0.2)
            expect(config.toolBudget).to.deep.equal({
                maxCalls: 8,
                maxReadBytes: 524288,
                maxGlobResults: 50,
                maxGrepResults: 50
            })
            expect(config.toolPolicy.denyPaths).to.deep.equal(DEFAULT_DENY_PATHS)
            expect(config.toolPolicy.allowList).to.equal(false)
        })

        it('applies step params over defaults', () => {
            const resolved = resolveReviewConfig(
                makeParams({
                    rulePacks: [' payment ', 'payment', 'privacy-security', ''],
                    configPath: ' custom/review.yaml ',
                    ignorePaths: [' step/', '  '],
                    knowledgePaths: ['docs/a.md', ' '],
                    knowledgeDiscovery: false,
                    includeDirectoryKnowledge: false,
                    maxKnowledgeDocBytes: 100,
                    maxKnowledgeTotalBytes: 200,
                    maxInlineRules: 3,
                    enableLoadRulesTool: false,
                    includePreexisting: true,
                    notifyOnSkip: true,
                    postSummaryWhenNoFindings: false,
                    dedupeComments: false,
                    concurrency: 8,
                    maxDiffBytesPerFile: 1000,
                    llmTimeoutMs: 500,
                    contextMode: 'single_shot',
                    toolMaxCalls: 2,
                    toolMaxReadBytes: 3,
                    toolMaxGlobResults: 4,
                    toolMaxGrepResults: 5,
                    infraFailureMode: 'fail_step',
                    llmChatPrompt: 'legacy prompt',
                    modelName: '  custom-model ',
                    aiBaseUrl: ' https://example.test/v1 ',
                    temperature: 1.2,
                    yunxiaoToken: 'token-value',
                    orgId: 'org-1',
                    dashscopeApikey: 'key-value'
                })
            )
            const config = resolved.config
            expect(resolved.warnings).to.deep.equal([])
            expect(config.enabledPacks).to.deep.equal([
                'payment',
                'privacy-security'
            ])
            expect(config.configPath).to.equal('custom/review.yaml')
            expect(config.ignorePaths).to.deep.equal(['step/'])
            expect(config.knowledgePaths).to.deep.equal(['docs/a.md'])
            expect(config.knowledgeDiscovery).to.equal(false)
            expect(config.includeDirectoryKnowledge).to.equal(false)
            expect(config.maxKnowledgeDocBytes).to.equal(100)
            expect(config.maxKnowledgeTotalBytes).to.equal(200)
            expect(config.ruleDisclosure).to.deep.equal({
                maxInlineRules: 3,
                enableLoadRulesTool: false
            })
            expect(config.includePreexisting).to.equal(true)
            expect(config.notifyOnSkip).to.equal(true)
            expect(config.postSummaryWhenNoFindings).to.equal(false)
            expect(config.dedupeComments).to.equal(false)
            expect(config.concurrency).to.equal(8)
            expect(config.maxDiffBytesPerFile).to.equal(1000)
            expect(config.llmTimeoutMs).to.equal(500)
            expect(config.contextMode).to.equal('single_shot')
            expect(config.toolBudget).to.deep.equal({
                maxCalls: 2,
                maxReadBytes: 3,
                maxGlobResults: 4,
                maxGrepResults: 5
            })
            expect(config.infraFailureMode).to.equal('fail_step')
            expect(config.llmChatPrompt).to.equal('legacy prompt')
            expect(config.modelName).to.equal('custom-model')
            expect(config.aiBaseUrl).to.equal('https://example.test/v1')
            expect(config.temperature).to.equal(1.2)
            expect(config.yunxiaoToken).to.equal('token-value')
            expect(config.orgId).to.equal('org-1')
            expect(config.dashscopeApikey).to.equal('key-value')
        })

        it('resolves secret params with step priority, placeholder fallback and missing values', () => {
            const direct = resolveReviewConfig(
                parseParams({
                    yunxiaoToken: 'step-token',
                    dashscopeApikey: 'step-key',
                    YUNXIAO_TOKEN: 'env-token',
                    BAILIAN_APIKEY: 'env-key'
                } as NodeJS.ProcessEnv)
            )
            expect(direct.config.yunxiaoToken).to.equal('step-token')
            expect(direct.config.dashscopeApikey).to.equal('step-key')

            const placeholderFallback = resolveReviewConfig(
                parseParams({
                    yunxiaoToken: '${YUNXIAO_TOKEN}',
                    dashscopeApikey: '${BAILIAN_APIKEY}',
                    YUNXIAO_TOKEN: 'env-token',
                    BAILIAN_APIKEY: 'env-key'
                } as NodeJS.ProcessEnv)
            )
            expect(placeholderFallback.config.yunxiaoToken).to.equal(
                'env-token'
            )
            expect(placeholderFallback.config.dashscopeApikey).to.equal(
                'env-key'
            )

            const emptyFallback = resolveReviewConfig(
                parseParams({
                    yunxiaoToken: '',
                    dashscopeApikey: '   ',
                    YUNXIAO_TOKEN: 'env-token',
                    BAILIAN_APIKEY: 'env-key'
                } as NodeJS.ProcessEnv)
            )
            expect(emptyFallback.config.yunxiaoToken).to.equal('env-token')
            expect(emptyFallback.config.dashscopeApikey).to.equal('env-key')

            const missing = resolveReviewConfig(
                parseParams({
                    yunxiaoToken: '${YUNXIAO_TOKEN}',
                    dashscopeApikey: '${BAILIAN_APIKEY}'
                } as NodeJS.ProcessEnv)
            )
            expect(missing.config.yunxiaoToken).to.equal('')
            expect(missing.config.dashscopeApikey).to.equal('')
            const snapshot = describeConfigSnapshot(missing.config)
            expect(snapshot.yunxiaoTokenConfigured).to.equal(false)
            expect(snapshot.dashscopeApikeyConfigured).to.equal(false)
        })

        it('never exposes resolved pipeline secret fallback values in snapshots', () => {
            const resolved = resolveReviewConfig(
                parseParams({
                    yunxiaoToken: '${YUNXIAO_TOKEN}',
                    dashscopeApikey: '${BAILIAN_APIKEY}',
                    YUNXIAO_TOKEN: 'env-secret-token',
                    BAILIAN_APIKEY: 'env-secret-key'
                } as NodeJS.ProcessEnv)
            )
            const snapshot = describeConfigSnapshot(resolved.config)
            expect(snapshot.yunxiaoTokenConfigured).to.equal(true)
            expect(snapshot.dashscopeApikeyConfigured).to.equal(true)
            const serialized = JSON.stringify(snapshot)
            expect(serialized).to.not.include('env-secret-token')
            expect(serialized).to.not.include('env-secret-key')
            expect(snapshot).to.not.have.property('yunxiaoToken')
            expect(snapshot).to.not.have.property('dashscopeApikey')
        })

        it('falls back to payment when rulePacks is empty', () => {
            const resolved = resolveReviewConfig(makeParams({rulePacks: []}))
            expect(resolved.config.enabledPacks).to.deep.equal(['payment'])
        })

        it('rejects unknown rule packs when availablePackIds is provided', () => {
            expect(() =>
                resolveReviewConfig(makeParams({rulePacks: ['payment', 'ghost']}), {
                    availablePackIds: ['payment', 'privacy-security']
                })
            ).to.throw(/未知规则包 ID: ghost/)
            expect(() =>
                resolveReviewConfig(makeParams({rulePacks: ['payment']}), {
                    availablePackIds: ['payment']
                })
            ).to.not.throw()
        })

        it('merges repo yaml ignores before step ignore paths', () => {
            const yamlText = [
                'reviews:',
                '  ignores:',
                '    - "repo/"',
                '    - "!repo/keep.php"',
                '  pack_instructions:',
                '    payment:',
                '      strategy: prepend',
                '      content: "repo pack prompt"',
                '  path_instructions:',
                '    - path: "**/*.php"',
                '      instructions:',
                '        payment: "repo path prompt"'
            ].join('\n')
            const resolved = resolveReviewConfig(
                makeParams({ignorePaths: ['step/', 'step-2/']}),
                {repoConfigText: yamlText, repoConfigPath: '.aliyun/custom.yaml'}
            )
            expect(resolved.config.ignorePaths).to.deep.equal([
                'repo/',
                '!repo/keep.php',
                'step/',
                'step-2/'
            ])
            expect(resolved.config.packInstructions.payment.content).to.equal(
                'repo pack prompt'
            )
            expect(resolved.config.pathInstructions).to.have.length(1)
            expect(resolved.configRef).to.deep.equal({
                path: '.aliyun/custom.yaml',
                sha256: sha256Hex(yamlText)
            })
            expect(resolved.repoConfig).to.not.equal(undefined)
            expect(resolved.repoConfig?.ignores).to.deep.equal([
                'repo/',
                '!repo/keep.php'
            ])
        })

        it('uses configPath as configRef path when repoConfigPath is omitted', () => {
            const yamlText = 'reviews:\n  ignores: []'
            const resolved = resolveReviewConfig(
                makeParams({configPath: 'cfg/review.yaml'}),
                {repoConfigText: yamlText}
            )
            expect(resolved.configRef?.path).to.equal('cfg/review.yaml')
            expect(resolved.configRef?.sha256).to.equal(sha256Hex(yamlText))
        })

        it('propagates repo config warnings including unknown packs', () => {
            const seen: string[] = []
            const resolved = resolveReviewConfig(makeParams(), {
                repoConfigText: [
                    'reviews:',
                    '  mystery: true',
                    '  pack_instructions:',
                    '    payment: "ok"',
                    '    privacy-security: "disabled"'
                ].join('\n'),
                warn: message => seen.push(message)
            })
            expect(resolved.warnings).to.deep.include(
                'reviews 存在未知字段（已忽略）: mystery'
            )
            expect(resolved.warnings).to.deep.include(
                'reviews.pack_instructions.privacy-security 指定了未启用规则包，已忽略'
            )
            expect(seen).to.deep.equal(resolved.warnings)
            expect(Object.keys(resolved.config.packInstructions)).to.deep.equal([
                'payment'
            ])
        })

        it('includes repo pack instructions when the pack is enabled', () => {
            const resolved = resolveReviewConfig(
                makeParams({rulePacks: ['payment', 'privacy-security']}),
                {
                    repoConfigText:
                        'reviews:\n  pack_instructions:\n    privacy-security: "ok"'
                }
            )
            expect(resolved.warnings).to.deep.equal([])
            expect(
                Object.keys(resolved.config.packInstructions)
            ).to.deep.equal(['privacy-security'])
        })

        it('treats missing repoConfigText as no config file', () => {
            const resolved = resolveReviewConfig(makeParams(), {
                repoConfigText: undefined
            })
            expect(resolved.configRef).to.equal(undefined)
            expect(resolved.repoConfig).to.equal(undefined)
            const nullResolved = resolveReviewConfig(makeParams(), {
                repoConfigText: null
            })
            expect(nullResolved.configRef).to.equal(undefined)
        })

        it('throws on empty or whitespace repo config text', () => {
            expect(() =>
                resolveReviewConfig(makeParams(), {repoConfigText: '   '})
            ).to.throw(/缺少 reviews 根结构|根节点必须是对象/)
            expect(() =>
                resolveReviewConfig(makeParams(), {repoConfigText: ''})
            ).to.throw(/根节点必须是对象/)
        })

        it('clamps out-of-range numeric params and records warnings', () => {
            const resolved = resolveReviewConfig(
                makeParams({
                    concurrency: 99,
                    temperature: 5,
                    maxInlineRules: 1001,
                    toolMaxCalls: -5,
                    toolMaxGlobResults: 99999,
                    toolMaxGrepResults: 99999,
                    toolMaxReadBytes: -1,
                    maxDiffBytesPerFile: 0,
                    llmTimeoutMs: 0,
                    maxKnowledgeDocBytes: 0,
                    maxKnowledgeTotalBytes: -10
                })
            )
            const config = resolved.config
            expect(config.concurrency).to.equal(10)
            expect(config.temperature).to.equal(2)
            expect(config.ruleDisclosure.maxInlineRules).to.equal(1000)
            expect(config.toolBudget.maxCalls).to.equal(0)
            expect(config.toolBudget.maxGlobResults).to.equal(10000)
            expect(config.toolBudget.maxGrepResults).to.equal(10000)
            expect(config.toolBudget.maxReadBytes).to.equal(0)
            expect(config.maxDiffBytesPerFile).to.equal(1)
            expect(config.llmTimeoutMs).to.equal(1)
            expect(config.maxKnowledgeDocBytes).to.equal(1)
            expect(config.maxKnowledgeTotalBytes).to.equal(1)
            const warnings = resolved.warnings.join('\n')
            expect(warnings).to.include('concurrency 高于允许范围 10')
            expect(warnings).to.include('temperature 高于允许范围 2')
            expect(warnings).to.include('maxInlineRules 高于允许范围 1000')
            expect(warnings).to.include('toolMaxCalls 低于允许范围 0')
            expect(warnings).to.include('toolMaxGlobResults 高于允许范围 10000')
            expect(warnings).to.include('toolMaxGrepResults 高于允许范围 10000')
        })

        it('clamps below-minimum values and non-finite values', () => {
            const resolved = resolveReviewConfig(
                makeParams({
                    concurrency: 0,
                    temperature: -1,
                    maxInlineRules: 0,
                    maxKnowledgeDocBytes: Number.NaN
                })
            )
            expect(resolved.config.concurrency).to.equal(1)
            expect(resolved.config.temperature).to.equal(0)
            expect(resolved.config.ruleDisclosure.maxInlineRules).to.equal(1)
            expect(resolved.config.maxKnowledgeDocBytes).to.equal(1)
            expect(resolved.warnings.join('\n')).to.include(
                'concurrency 低于允许范围 1'
            )
            expect(resolved.warnings.join('\n')).to.include(
                'temperature 低于允许范围 0'
            )
        })

        it('normalizes invalid enum params to safe defaults', () => {
            const resolved = resolveReviewConfig(
                makeParams({
                    contextMode: 'bogus' as any,
                    infraFailureMode: 'bogus' as any,
                    temperature: Number.NaN
                })
            )
            expect(resolved.config.contextMode).to.equal('auto')
            expect(resolved.config.infraFailureMode).to.equal(
                'mark_unavailable'
            )
            expect(resolved.config.temperature).to.equal(0.2)
        })
    })

    describe('createDefaultReviewConfig', () => {
        it('returns independent mutable copies of arrays and objects', () => {
            const first = createDefaultReviewConfig()
            const second = createDefaultReviewConfig()
            expect(first).to.not.equal(second)
            first.ignorePaths.push('x')
            first.toolPolicy.denyPaths.push('secret')
            first.toolBudget.maxCalls = 99
            expect(second.ignorePaths).to.deep.equal([])
            expect(second.toolPolicy.denyPaths).to.deep.equal(DEFAULT_DENY_PATHS)
            expect(second.toolBudget.maxCalls).to.equal(8)
        })
    })

    describe('describeConfigSnapshot masking', () => {
        it('reports only configured flags and never exposes secret values', () => {
            const config = createDefaultReviewConfig()
            config.yunxiaoToken = 'super-secret-token'
            config.dashscopeApikey = 'super-secret-key'
            config.ignorePaths = ['vendor/', 'dist/']
            config.llmChatPrompt = 'do not leak prompt'
            const snapshot = describeConfigSnapshot(config)
            expect(snapshot.yunxiaoTokenConfigured).to.equal(true)
            expect(snapshot.dashscopeApikeyConfigured).to.equal(true)
            expect(snapshot.ignoreCount).to.equal(2)
            const serialized = JSON.stringify(snapshot)
            expect(serialized).to.not.include('super-secret-token')
            expect(serialized).to.not.include('super-secret-key')
            expect(serialized).to.not.include('do not leak prompt')
            expect(snapshot).to.not.have.property('yunxiaoToken')
            expect(snapshot).to.not.have.property('dashscopeApikey')
        })

        it('reports false flags for missing or empty secrets', () => {
            const config = createDefaultReviewConfig()
            config.yunxiaoToken = ''
            config.dashscopeApikey = undefined
            const snapshot = describeConfigSnapshot(config)
            expect(snapshot.yunxiaoTokenConfigured).to.equal(false)
            expect(snapshot.dashscopeApikeyConfigured).to.equal(false)
        })

        it('copies mutable nested snapshot fields', () => {
            const config = createDefaultReviewConfig()
            const snapshot = describeConfigSnapshot(config)
            ;(snapshot.enabledPacks as string[]).push('ghost')
            ;(snapshot.toolBudget as {maxCalls: number}).maxCalls = 0
            expect(config.enabledPacks).to.deep.equal(['payment'])
            expect(config.toolBudget.maxCalls).to.equal(8)
        })
    })
})
