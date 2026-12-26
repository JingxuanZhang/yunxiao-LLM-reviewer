import {expect} from 'chai'
import * as fs from 'fs'
import * as path from 'path'
import {
    checkBundleContent,
    validateBundle
} from '../scripts/check-bundle'
import {buildAllPacks, generatePacksTs} from '../scripts/lib/rule-packs'

describe('bundle embedding', () => {
    const buildResult = buildAllPacks({
        writePrompt: false,
        writeGenerated: false
    })
    const packs = buildResult.packs
    const embeddedFixture = generatePacksTs(packs)

    it('accepts a bundle that embeds all rule packs, rules, spec refs and prompt bodies', () => {
        expect(checkBundleContent(embeddedFixture, packs)).to.deep.equal([])
    })

    it('reports missing rule ids, spec refs and prompt content', () => {
        const payment = packs.find(pack => pack.manifest.id === 'payment')
        expect(payment).to.not.equal(undefined)
        const ruleId = (payment as any).rules[0].ruleId as string
        const missingRule = embeddedFixture.split(ruleId).join('PAY-REMOVED')
        const ruleIssues = checkBundleContent(missingRule, packs)
        expect(ruleIssues.join('\n')).to.include(
            `缺少规则 ruleId: ${ruleId}`
        )

        const missingSpecHash = embeddedFixture
            .split(payment!.manifest.specRef.sha256)
            .join('0'.repeat(64))
        expect(
            checkBundleContent(missingSpecHash, packs).join('\n')
        ).to.include('缺少规范哈希')

        const missingPrompt = embeddedFixture
            .split(payment!.promptHash)
            .join('0'.repeat(64))
        expect(
            checkBundleContent(missingPrompt, packs).join('\n')
        ).to.include('缺少提示词哈希')
    })

    it('rejects runtime dependencies on external review-rules files', () => {
        const externalRefs = [
            "fs.readFileSync(path.resolve(__dirname, '../review-rules/packs/payment/prompt.md'), 'utf8')",
            "require('../review-rules/packs/payment/prompt.md')",
            "const rulesRoot = path.join(process.cwd(), 'review-rules')"
        ]
        for (const snippet of externalRefs) {
            const issues = checkBundleContent(
                `${embeddedFixture}\n${snippet}`,
                packs
            )
            expect(issues.join('\n')).to.include('外部 review-rules')
        }
    })

    it('validates the current dist bundle when it has been built', function () {
        const distPath = path.resolve(__dirname, '../dist/index.js')
        if (!fs.existsSync(distPath)) {
            this.skip()
        }
        const result = validateBundle({bundlePath: distPath})
        expect(result.issues).to.deep.equal([])
        expect(result.ok).to.equal(true)
        expect(result.sha256).to.match(/^[a-f0-9]{64}$/)
        for (const pack of result.checkedPacks) {
            expect(pack.ruleCount).to.be.greaterThan(0)
            expect(pack.promptHash).to.match(/^[a-f0-9]{64}$/)
        }
    })
})
