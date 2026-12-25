import {expect} from 'chai'
import {
    determineReviewTargets,
    getEnabledPacks,
    isFileInPackScope,
    listAvailablePackIds,
    loadEmbeddedPacks,
    routeRulesForFile,
    validateRulePack
} from '../src/prompt_pack'
import type {
    ChangedFile,
    PathInstruction,
    RulePack
} from '../src/types'

function clonePack(pack: RulePack): any {
    return JSON.parse(JSON.stringify(pack))
}

function expectIssue(issues: string[], pattern: RegExp): void {
    expect(
        issues.some(issue => pattern.test(issue)),
        `expected issues to match ${pattern}: ${issues.join(' | ')}`
    ).to.equal(true)
}

function makeChangedFile(
    fileName: string,
    options: {
        changeType?: ChangedFile['changeType']
        ignored?: boolean
        diff?: string
    } = {}
): ChangedFile {
    const diff = options.diff ?? '+line'
    return {
        fileName,
        changeType: options.changeType ?? 'added',
        ignored: options.ignored ?? false,
        candidatePacks: [],
        hunks: [
            {
                fileName,
                startLine: 1,
                diff,
                addedLines: [1],
                truncated: false
            }
        ],
        addedLineNumbers: [1],
        diffBytes: Buffer.byteLength(diff, 'utf8')
    }
}

describe('prompt_pack', () => {
    const embeddedPacks = loadEmbeddedPacks()
    const paymentPack = embeddedPacks.find(pack => pack.id === 'payment')!
    const privacyPack = embeddedPacks.find(
        pack => pack.id === 'privacy-security'
    )!

    describe('validateRulePack', () => {
        it('accepts the embedded packs', () => {
            expect(validateRulePack(paymentPack)).to.deep.equal([])
            expect(validateRulePack(privacyPack)).to.deep.equal([])
        })

        it('rejects non-object values', () => {
            expect(validateRulePack(null)).to.deep.equal(['规则包必须是对象'])
            expect(validateRulePack('pack')).to.deep.equal(['规则包必须是对象'])
        })

        it('validates id, version, displayName and outputContract', () => {
            const invalidId = clonePack(paymentPack)
            invalidId.id = 'Bad_ID'
            expectIssue(validateRulePack(invalidId), /规则包 id 非法/)

            const invalidVersion = clonePack(paymentPack)
            invalidVersion.version = '1.0'
            expectIssue(validateRulePack(invalidVersion), /规则包 version 非法/)

            const missingDisplayName = clonePack(paymentPack)
            missingDisplayName.displayName = '  '
            expectIssue(
                validateRulePack(missingDisplayName),
                /displayName 必须是非空字符串/
            )

            const badContract = clonePack(paymentPack)
            badContract.outputContract = 'other/v1'
            expectIssue(
                validateRulePack(badContract),
                /outputContract 必须为 review-finding\/v1/
            )
        })

        it('validates severityScale and specRef', () => {
            const emptyScale = clonePack(paymentPack)
            emptyScale.severityScale = []
            expectIssue(
                validateRulePack(emptyScale),
                /severityScale 必须是非空数组/
            )

            const unknownSeverity = clonePack(paymentPack)
            unknownSeverity.severityScale = ['high', 'critical']
            expectIssue(
                validateRulePack(unknownSeverity),
                /severityScale 包含非法等级/
            )

            const missingSpecRef = clonePack(paymentPack)
            delete missingSpecRef.specRef
            expectIssue(validateRulePack(missingSpecRef), /缺少 specRef/)

            const badSpecRef = clonePack(paymentPack)
            badSpecRef.specRef = {
                document: '',
                version: '',
                sha256: 'not-a-hash'
            }
            const specIssues = validateRulePack(badSpecRef)
            expectIssue(specIssues, /specRef.document/)
            expectIssue(specIssues, /specRef.version/)
            expectIssue(specIssues, /specRef.sha256/)
        })

        it('requires triggers to contain pathGlobs or contentKeywords', () => {
            const missingTriggers = clonePack(paymentPack)
            delete missingTriggers.triggers
            expectIssue(validateRulePack(missingTriggers), /缺少 triggers/)

            const emptyTriggers = clonePack(paymentPack)
            emptyTriggers.triggers = {pathGlobs: [], contentKeywords: []}
            expectIssue(
                validateRulePack(emptyTriggers),
                /至少需要一个 pathGlobs 或 contentKeywords/
            )
        })

        it('validates promptBody headings and promptHash consistency', () => {
            const missingHeading = clonePack(paymentPack)
            missingHeading.promptBody = missingHeading.promptBody.replace(
                '## 7. 规范引用',
                '## 7. 规范引用已删除'
            )
            expectIssue(
                validateRulePack(missingHeading),
                /缺少必需章节: ## 7\. 规范引用/
            )

            const hashMismatch = clonePack(paymentPack)
            hashMismatch.promptBody = `${hashMismatch.promptBody}\n`
            expectIssue(
                validateRulePack(hashMismatch),
                /promptHash 与 promptBody 不一致/
            )

            const missingPrompt = clonePack(paymentPack)
            missingPrompt.promptBody = ''
            expectIssue(
                validateRulePack(missingPrompt),
                /缺少嵌入的 promptBody/
            )
        })

        it('validates rule definitions and rule coverage in promptBody', () => {
            const emptyRules = clonePack(paymentPack)
            emptyRules.rules = []
            expectIssue(validateRulePack(emptyRules), /rules 必须是非空数组/)

            const duplicate = clonePack(paymentPack)
            duplicate.rules.push({...duplicate.rules[0]})
            expectIssue(validateRulePack(duplicate), /ruleId 重复/)

            const unlisted = clonePack(paymentPack)
            unlisted.rules.push({
                ...unlisted.rules[0],
                ruleId: 'PAY-NOT-IN-PROMPT'
            })
            expectIssue(
                validateRulePack(unlisted),
                /规则 PAY-NOT-IN-PROMPT 未出现在 promptBody 规则条款中/
            )

            const badClause = clonePack(paymentPack)
            badClause.rules[0].specClause = 'bad clause!'
            expectIssue(validateRulePack(badClause), /specClause 非法/)

            const badRisk = clonePack(paymentPack)
            badRisk.rules[0].defaultRisk = 'critical'
            expectIssue(
                validateRulePack(badRisk),
                /defaultRisk 必须属于 severityScale/
            )

            const missingFields = clonePack(paymentPack)
            missingFields.rules[0].title = ''
            missingFields.rules[0].ruleText = ' '
            missingFields.rules[0].why = ''
            const fieldIssues = validateRulePack(missingFields)
            expectIssue(fieldIssues, /rules\[0\]\.title/)
            expectIssue(fieldIssues, /rules\[0\]\.ruleText/)
            expectIssue(fieldIssues, /rules\[0\]\.why/)

            const missingRuleId = clonePack(paymentPack)
            missingRuleId.rules[0].ruleId = ''
            expectIssue(
                validateRulePack(missingRuleId),
                /rules\[0\]\.ruleId 必须是非空字符串/
            )
        })
    })

    describe('loadEmbeddedPacks / listAvailablePackIds / getEnabledPacks', () => {
        it('loads payment and privacy-security packs', () => {
            const ids = listAvailablePackIds(embeddedPacks)
            expect(ids).to.include('payment')
            expect(ids).to.include('privacy-security')
            expect(paymentPack.version).to.equal('1.0.0')
            expect(paymentPack.specRef).to.include({
                document: '支付开发规范_精简版_V1.0.md',
                version: 'V1.0'
            })
            expect(privacyPack.id).to.equal('privacy-security')
        })

        it('returns deep copies that do not mutate embedded data', () => {
            const first = loadEmbeddedPacks()
            first[0].displayName = 'mutated'
            first[0].rules![0].title = 'mutated'
            const second = loadEmbeddedPacks()
            expect(second[0].displayName).to.not.equal('mutated')
            expect(second[0].rules![0].title).to.not.equal('mutated')
        })

        it('resolves enabled packs by id, trimming and deduplicating', () => {
            const result = getEnabledPacks(
                [' privacy-security ', 'payment', 'payment', '  '],
                embeddedPacks
            )
            expect(result.map(pack => pack.id)).to.deep.equal([
                'privacy-security',
                'payment'
            ])
            expect(getEnabledPacks(['payment'])).to.have.length(1)
        })

        it('throws configError for unknown pack ids', () => {
            expect(() => getEnabledPacks(['ghost'], embeddedPacks)).to.throw(
                /未知规则包 ID: ghost/
            )
            try {
                getEnabledPacks(['ghost'], embeddedPacks)
            } catch (error) {
                expect((error as any).category).to.equal('config_error')
            }
        })
    })

    describe('isFileInPackScope', () => {
        it('enforces include and exclude globs', () => {
            expect(isFileInPackScope(paymentPack, 'src/Pay/Payment.php')).to.equal(
                true
            )
            expect(isFileInPackScope(paymentPack, 'src/Pay/notes.txt')).to.equal(
                false
            )
            expect(isFileInPackScope(paymentPack, 'tests/FooPay.php')).to.equal(
                false
            )
            expect(isFileInPackScope(paymentPack, 'src/tests/FooPay.php')).to.equal(
                false
            )
            expect(isFileInPackScope(privacyPack, 'src/privacy/Auth.php')).to.equal(
                true
            )
            expect(isFileInPackScope(privacyPack, 'src/privacy/Auth.rb')).to.equal(
                false
            )
        })

        it('accepts all files when scope is missing', () => {
            const noScope = clonePack(paymentPack)
            delete noScope.scope
            expect(isFileInPackScope(noScope, 'anything/at/all.txt')).to.equal(
                true
            )
        })
    })

    describe('determineReviewTargets', () => {
        it('targets payment paths via pack path triggers', () => {
            const targets = determineReviewTargets(
                [makeChangedFile('src/Pay/Payment.php')],
                embeddedPacks
            )
            expect(targets).to.have.length(1)
            const target = targets[0]
            expect(target.fileName).to.equal('src/Pay/Payment.php')
            expect(target.candidatePacks).to.deep.equal(['payment'])
            expect(target.matchedBy).to.deep.equal([
                {packId: 'payment', reason: 'path', pattern: '**/*Pay*'}
            ])
            expect(target.inScope).to.equal(true)
            expect(target.willReview).to.equal(true)
            expect(target.skipReason).to.equal(undefined)
        })

        it('marks non-payment files as no_trigger', () => {
            const targets = determineReviewTargets(
                [makeChangedFile('src/Common/Utils.php')],
                embeddedPacks
            )
            expect(targets[0].candidatePacks).to.deep.equal([])
            expect(targets[0].inScope).to.equal(false)
            expect(targets[0].willReview).to.equal(false)
            expect(targets[0].skipReason).to.equal('no_trigger')
        })

        it('matches payment by content keyword when path does not match', () => {
            const targets = determineReviewTargets(
                [makeChangedFile('src/Common/Utils.php', {diff: '+total_fee'})],
                embeddedPacks
            )
            expect(targets[0].candidatePacks).to.deep.equal(['payment'])
            expect(targets[0].matchedBy).to.deep.equal([
                {packId: 'payment', reason: 'keyword', pattern: 'total_fee'}
            ])
            expect(targets[0].willReview).to.equal(true)
        })

        it('prefers explicit contents map over diff text', () => {
            const targets = determineReviewTargets(
                [makeChangedFile('src/Common/Utils.php', {diff: '+nothing'})],
                embeddedPacks,
                [],
                {contents: new Map([['src/Common/Utils.php', 'bcadd(1, 2)']])}
            )
            expect(targets[0].candidatePacks).to.deep.equal(['payment'])
            expect(targets[0].matchedBy[0].reason).to.equal('keyword')
        })

        it('skips ignored files before trigger matching', () => {
            const targets = determineReviewTargets(
                [makeChangedFile('src/Pay/Payment.php', {ignored: true})],
                embeddedPacks
            )
            expect(targets[0].candidatePacks).to.deep.equal([])
            expect(targets[0].inScope).to.equal(false)
            expect(targets[0].willReview).to.equal(false)
            expect(targets[0].skipReason).to.equal('ignored')
        })

        it('skips deleted and binary files', () => {
            const targets = determineReviewTargets(
                [
                    makeChangedFile('src/Pay/Payment.php', {
                        changeType: 'deleted'
                    }),
                    makeChangedFile('src/Pay/Other.php', {changeType: 'binary'})
                ],
                embeddedPacks
            )
            expect(targets.map(target => target.skipReason)).to.deep.equal([
                'deleted_or_binary',
                'deleted_or_binary'
            ])
            expect(targets.every(target => !target.willReview)).to.equal(true)
        })

        it('marks triggered files outside pack scope as out_of_scope', () => {
            const targets = determineReviewTargets(
                [makeChangedFile('tests/FooPay.php')],
                embeddedPacks
            )
            expect(targets[0].candidatePacks).to.deep.equal([])
            expect(targets[0].skipReason).to.equal('out_of_scope')
            expect(targets[0].willReview).to.equal(false)
        })

        it('applies path_instructions as candidate matches', () => {
            const pathInstructions: PathInstruction[] = [
                {
                    path: '**/special.php',
                    instructions: {
                        payment: {
                            strategy: 'append',
                            content: 'custom'
                        }
                    }
                }
            ]
            const targets = determineReviewTargets(
                [makeChangedFile('src/special.php')],
                embeddedPacks,
                pathInstructions
            )
            expect(targets[0].candidatePacks).to.deep.equal(['payment'])
            expect(targets[0].matchedBy).to.deep.equal([
                {
                    packId: 'payment',
                    reason: 'path',
                    pattern: 'path_instructions:**/special.php'
                }
            ])
            expect(targets[0].willReview).to.equal(true)
        })

        it('ignores path_instructions for packs that are not loaded', () => {
            const pathInstructions: PathInstruction[] = [
                {
                    path: '**/*.php',
                    instructions: {
                        ghost: {strategy: 'append', content: 'x'}
                    }
                }
            ]
            const targets = determineReviewTargets(
                [makeChangedFile('src/special.php')],
                embeddedPacks,
                pathInstructions
            )
            expect(targets[0].candidatePacks).to.deep.equal([])
            expect(targets[0].skipReason).to.equal('no_trigger')
        })

        it('matches privacy-security by path and keyword', () => {
            const targets = determineReviewTargets(
                [
                    makeChangedFile('src/privacy/Auth.php'),
                    makeChangedFile('src/Service.php', {diff: '+password = 1'})
                ],
                embeddedPacks
            )
            expect(targets[0].candidatePacks).to.deep.equal([
                'privacy-security'
            ])
            expect(targets[1].candidatePacks).to.deep.equal([
                'privacy-security'
            ])
            expect(targets[1].matchedBy[0].reason).to.equal('keyword')
        })

        it('normalizes changed file paths', () => {
            const targets = determineReviewTargets(
                [makeChangedFile('./src\\\\Pay//Payment.php')],
                embeddedPacks
            )
            expect(targets[0].fileName).to.equal('src/Pay/Payment.php')
            expect(targets[0].candidatePacks).to.deep.equal(['payment'])
        })
    })

    describe('routeRulesForFile', () => {
        it('selects rules matching path or content and catalogs the rest', () => {
            const result = routeRulesForFile(
                paymentPack,
                'src/Pay/Payment.php',
                'const x = out_trade_no; notify(); callback()'
            )
            expect(result.selected.length).to.be.greaterThan(0)
            expect(result.catalog.length).to.be.greaterThan(0)
            expect(result.selected.length + result.catalog.length).to.equal(
                paymentPack.rules!.length
            )
            const selectedIds = result.selected.map(rule => rule.ruleId)
            expect(selectedIds).to.include('PAY-ACCESS-001')
            expect(selectedIds).to.include('PAY-CB-001')
            expect(result.catalog.map(rule => rule.ruleId)).to.not.include(
                'PAY-ACCESS-001'
            )
        })

        it('supports group triggers when groups option is provided', () => {
            const result = routeRulesForFile(paymentPack, 'x', 'y', {
                groups: ['access']
            })
            const selectedIds = result.selected.map(rule => rule.ruleId)
            expect(selectedIds).to.deep.equal(['PAY-ACCESS-001'])
            expect(result.catalog.length).to.equal(
                paymentPack.rules!.length - 1
            )
        })

        it('treats rules without triggers as always selected', () => {
            const pack = clonePack(paymentPack)
            pack.rules = [
                {
                    ruleId: 'PAY-ALWAYS',
                    specClause: 'PAY-ACCESS-001',
                    defaultRisk: 'low',
                    title: 'always',
                    ruleText: 'always selected',
                    why: 'because'
                }
            ]
            const result = routeRulesForFile(pack, 'unrelated.txt', 'nothing')
            expect(result.selected.map(rule => rule.ruleId)).to.deep.equal([
                'PAY-ALWAYS'
            ])
            expect(result.catalog).to.deep.equal([])
        })

        it('catalogs group-only rules when no group matches', () => {
            const pack = clonePack(paymentPack)
            pack.rules = [
                {
                    ruleId: 'PAY-GROUP',
                    specClause: 'PAY-ACCESS-001',
                    defaultRisk: 'low',
                    title: 'group',
                    ruleText: 'group only',
                    why: 'because',
                    triggers: {groups: ['access']}
                }
            ]
            expect(
                routeRulesForFile(pack, 'x', 'y').selected
            ).to.deep.equal([])
            expect(
                routeRulesForFile(pack, 'x', 'y').catalog.map(r => r.ruleId)
            ).to.deep.equal(['PAY-GROUP'])
        })

        it('selects rules with empty trigger objects', () => {
            const pack = clonePack(paymentPack)
            pack.rules = [
                {
                    ruleId: 'PAY-EMPTY-TRIGGER',
                    specClause: 'PAY-ACCESS-001',
                    defaultRisk: 'low',
                    title: 'empty',
                    ruleText: 'empty trigger',
                    why: 'because',
                    triggers: {}
                }
            ]
            const result = routeRulesForFile(pack, 'x', 'y')
            expect(result.selected.map(rule => rule.ruleId)).to.deep.equal([
                'PAY-EMPTY-TRIGGER'
            ])
        })

        it('does not select rules whose path and keyword triggers miss', () => {
            const pack = clonePack(paymentPack)
            pack.rules = [
                {
                    ruleId: 'PAY-MISS',
                    specClause: 'PAY-ACCESS-001',
                    defaultRisk: 'low',
                    title: 'miss',
                    ruleText: 'miss',
                    why: 'because',
                    triggers: {
                        pathGlobs: ['**/*.zzz'],
                        contentKeywords: ['needle']
                    }
                }
            ]
            const result = routeRulesForFile(pack, 'src/a.php', 'no match here')
            expect(result.selected).to.deep.equal([])
            expect(result.catalog.map(rule => rule.ruleId)).to.deep.equal([
                'PAY-MISS'
            ])
        })
    })
})
