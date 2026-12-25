import {expect} from 'chai'
import * as fs from 'fs'
import * as path from 'path'
import * as yaml from 'yaml'
import {
    checkSpecSync,
    formatSpecSyncReport,
    parseArgs,
    runSpecSyncCheck
} from '../scripts/check-spec-sync'
import {
    REPO_ROOT,
    TempRepo,
    createTempRepo
} from './helpers/fixtures'

const PAYMENT_SPEC_DOC = '支付开发规范_精简版_V1.0.md'

function copyIntoRoot(repo: TempRepo): void {
    fs.cpSync(
        path.join(REPO_ROOT, 'review-rules'),
        path.join(repo.dir, 'review-rules'),
        {recursive: true}
    )
    const specDocSource = path.join(REPO_ROOT, PAYMENT_SPEC_DOC)
    fs.copyFileSync(specDocSource, path.join(repo.dir, PAYMENT_SPEC_DOC))
    const generatedSource = path.join(
        REPO_ROOT,
        'yunxiao-review-step',
        'src',
        'generated',
        'packs.ts'
    )
    const generatedTarget = path.join(
        repo.dir,
        'yunxiao-review-step',
        'src',
        'generated',
        'packs.ts'
    )
    fs.mkdirSync(path.dirname(generatedTarget), {recursive: true})
    fs.copyFileSync(generatedSource, generatedTarget)
    const skillSource = path.join(
        REPO_ROOT,
        '.opencode',
        'skills',
        'payment-transaction-reconciliation-design',
        'SKILL.md'
    )
    const skillTarget = path.join(
        repo.dir,
        '.opencode',
        'skills',
        'payment-transaction-reconciliation-design',
        'SKILL.md'
    )
    fs.mkdirSync(path.dirname(skillTarget), {recursive: true})
    fs.copyFileSync(skillSource, skillTarget)
}

async function withTempRoot(
    fn: (repo: TempRepo) => void | Promise<void>
): Promise<void> {
    const repo = await createTempRepo({copyFixtureRepo: false})
    try {
        copyIntoRoot(repo)
        await fn(repo)
    } finally {
        await repo.cleanup()
    }
}

function editFile(
    repo: TempRepo,
    relativePath: string,
    editor: (content: string) => string
): void {
    const filePath = path.join(repo.dir, relativePath)
    const original = fs.readFileSync(filePath, 'utf8')
    fs.writeFileSync(filePath, editor(original), 'utf8')
}

describe('check-spec-sync', () => {
    it('passes on the current repository and aligns payment pack version/sha', () => {
        const report = runSpecSyncCheck()
        expect(report.ok).to.equal(true)
        expect(report.docHashMatches).to.equal(true)
        expect(report.missingClauseCoverage).to.deep.equal([])
        expect(report.unknownClauseRefs).to.deep.equal([])
        expect(report.ruleRenderMismatches).to.deep.equal([])
        expect(report.skillRefMismatches).to.deep.equal([])
        expect(report.details).to.deep.equal([])

        const syncConfig = yaml.parse(
            fs.readFileSync(
                path.join(REPO_ROOT, 'review-rules', 'spec', 'sync-config.yaml'),
                'utf8'
            )
        )
        const paymentSync = syncConfig.packs.find(
            (pack: any) => pack.id === 'payment'
        )
        const paymentManifest = yaml.parse(
            fs.readFileSync(
                path.join(
                    REPO_ROOT,
                    'review-rules',
                    'packs',
                    'payment',
                    'pack.yaml'
                ),
                'utf8'
            )
        )
        expect(paymentSync.version).to.equal(paymentManifest.version)
        const paymentIndex = yaml.parse(
            fs.readFileSync(
                path.join(
                    REPO_ROOT,
                    'review-rules',
                    'spec',
                    'payment-spec.index.yaml'
                ),
                'utf8'
            )
        )
        expect(paymentManifest.specRef.sha256.toLowerCase()).to.equal(
            String(paymentIndex.sha256).toLowerCase()
        )
    })

    it('exposes checkSpecSync alias', () => {
        expect(checkSpecSync).to.equal(runSpecSyncCheck)
    })

    it('passes on a copied repository root', async () => {
        await withTempRoot(repo => {
            const report = runSpecSyncCheck({root: repo.dir})
            expect(report.ok).to.equal(true)
            expect(report.docHashMatches).to.equal(true)
            expect(report.missingClauseCoverage).to.deep.equal([])
            expect(report.unknownClauseRefs).to.deep.equal([])
            expect(report.ruleRenderMismatches).to.deep.equal([])
        })
    })

    it('detects spec document hash mismatch', async () => {
        await withTempRoot(repo => {
            editFile(repo, PAYMENT_SPEC_DOC, content => `${content}\n<!-- tampered -->\n`)
            const report = runSpecSyncCheck({root: repo.dir})
            expect(report.ok).to.equal(false)
            expect(report.docHashMatches).to.equal(false)
            expect(
                report.details.some(detail =>
                    detail.includes('规范文档 SHA-256 与索引不一致')
                )
            ).to.equal(true)
        })
    })

    it('detects payment pack version mismatch against sync-config', async () => {
        await withTempRoot(repo => {
            editFile(repo, 'review-rules/spec/sync-config.yaml', content => {
                const config = yaml.parse(content)
                config.packs.find((pack: any) => pack.id === 'payment').version =
                    '9.9.9'
                return yaml.stringify(config)
            })
            const report = runSpecSyncCheck({root: repo.dir})
            expect(report.ok).to.equal(false)
            expect(
                report.details.some(detail =>
                    detail.includes(
                        '规则包 payment 版本不一致: manifest=1.0.0，sync-config=9.9.9'
                    )
                )
            ).to.equal(true)
        })
    })

    it('detects unknown specClause references', async () => {
        await withTempRoot(repo => {
            editFile(repo, 'review-rules/packs/payment/rules.yaml', content =>
                content.replace(
                    'specClause: PAY-ACCESS-001',
                    'specClause: PAY-UNKNOWN-999'
                )
            )
            const report = runSpecSyncCheck({root: repo.dir})
            expect(report.ok).to.equal(false)
            expect(report.unknownClauseRefs).to.include('PAY-UNKNOWN-999')
            expect(
                report.details.some(detail =>
                    detail.includes(
                        '引用了不存在的 specClause: PAY-UNKNOWN-999'
                    )
                )
            ).to.equal(true)
        })
    })

    it('detects missing mandatory clause coverage', async () => {
        await withTempRoot(repo => {
            editFile(
                repo,
                'review-rules/spec/payment-spec.index.yaml',
                content => {
                    const index = yaml.parse(content)
                    index.clauses.push({
                        clauseId: 'PAY-MISSING-001',
                        title: '未覆盖的强制条款',
                        mandatory: true,
                        section: '9.9'
                    })
                    return yaml.stringify(index)
                }
            )
            const report = runSpecSyncCheck({root: repo.dir})
            expect(report.ok).to.equal(false)
            expect(report.missingClauseCoverage).to.include('PAY-MISSING-001')
            expect(
                report.details.some(detail =>
                    detail.includes(
                        '强制条款未被任何规则覆盖: PAY-MISSING-001'
                    )
                )
            ).to.equal(true)
        })
    })

    it('detects prompt render mismatch between prompt.md and rules', async () => {
        await withTempRoot(repo => {
            editFile(
                repo,
                'review-rules/packs/payment/prompt.md',
                content => `${content}\n<!-- render mismatch -->\n`
            )
            const report = runSpecSyncCheck({root: repo.dir})
            expect(report.ok).to.equal(false)
            expect(
                report.ruleRenderMismatches.some(item =>
                    item.includes(
                        'prompt.md 与 rules.yaml + prompt.template.md 渲染结果不一致'
                    )
                )
            ).to.equal(true)
            expect(report.docHashMatches).to.equal(true)
        })
    })

    it('detects generated packs file mismatch', async () => {
        await withTempRoot(repo => {
            editFile(
                repo,
                'yunxiao-review-step/src/generated/packs.ts',
                content => `${content}\n// tampered\n`
            )
            const report = runSpecSyncCheck({root: repo.dir})
            expect(report.ok).to.equal(false)
            expect(
                report.ruleRenderMismatches.some(item =>
                    item.includes('嵌入式规则包文件与规则包渲染结果不一致')
                )
            ).to.equal(true)
        })
    })

    it('fails cleanly when sync config is missing', async () => {
        const repo = await createTempRepo({copyFixtureRepo: false})
        try {
            const report = runSpecSyncCheck({root: repo.dir})
            expect(report.ok).to.equal(false)
            expect(report.docHashMatches).to.equal(false)
            expect(
                report.details.some(detail =>
                    detail.includes('缺少规范同步配置')
                )
            ).to.equal(true)
        } finally {
            await repo.cleanup()
        }
    })

    it('formats pass and fail reports', () => {
        const pass = formatSpecSyncReport(runSpecSyncCheck())
        expect(pass).to.include('规范同步门禁: PASS')
        expect(pass).to.include('docHashMatches: true')

        const fail = formatSpecSyncReport({
            ok: false,
            docHashMatches: false,
            missingClauseCoverage: ['C-1'],
            unknownClauseRefs: ['U-1'],
            ruleRenderMismatches: ['R-1'],
            skillRefMismatches: ['S-1'],
            details: ['D-1']
        })
        expect(fail).to.include('规范同步门禁: FAIL')
        expect(fail).to.include('缺失强制条款覆盖:')
        expect(fail).to.include('  - C-1')
        expect(fail).to.include('未知 specClause 引用:')
        expect(fail).to.include('  - U-1')
        expect(fail).to.include('规则渲染/嵌入不一致:')
        expect(fail).to.include('  - R-1')
        expect(fail).to.include('设计技能引用不一致:')
        expect(fail).to.include('  - S-1')
        expect(fail).to.include('详情:')
        expect(fail).to.include('  - D-1')
    })

    it('parses CLI options', () => {
        expect(parseArgs([])).to.deep.equal({
            root: REPO_ROOT,
            json: false,
            help: false
        })
        expect(
            parseArgs(['--root', '/tmp/x', '--json', '--help'])
        ).to.deep.equal({
            root: '/tmp/x',
            json: true,
            help: true
        })
        expect(parseArgs(['--root=/tmp/y']).root).to.equal('/tmp/y')
    })
})
