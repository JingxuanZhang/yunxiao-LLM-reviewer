import {expect} from 'chai'
import * as fs from 'fs'
import * as path from 'path'
import * as yaml from 'yaml'
import {runSpecSyncCheck} from '../scripts/check-spec-sync'
import {
    REPO_ROOT,
    TempRepo,
    createTempRepo
} from './helpers/fixtures'

const PAYMENT_SPEC_DOC = '支付开发规范_精简版_V1.0.md'
const SKILL_REL =
    '.opencode/skills/payment-transaction-reconciliation-design/SKILL.md'
const SKILL_DIR_REL =
    '.opencode/skills/payment-transaction-reconciliation-design'
const REFERENCE_FILES = [
    'data-model-template.md',
    'state-machine-template.md',
    'reconciliation-checklist.md',
    'acceptance-checklist.md'
]

function readRepoFile(relativePath: string): string {
    return fs.readFileSync(path.join(REPO_ROOT, relativePath), 'utf8')
}

function loadSpecIndex(): {
    document: string
    version: string
    sha256: string
    clauses: Array<{clauseId: string; title: string; mandatory: boolean}>
} {
    return yaml.parse(
        readRepoFile('review-rules/spec/payment-spec.index.yaml')
    )
}

function loadPaymentPack(): {
    id: string
    version: string
    specRef: {document: string; version: string; sha256: string}
} {
    return yaml.parse(readRepoFile('review-rules/packs/payment/pack.yaml'))
}

function loadPaymentRules(): Array<{
    ruleId: string
    specClause: string
    defaultRisk: string
    title: string
    ruleText: string
    antiPatterns?: string[]
}> {
    const parsed = yaml.parse(
        readRepoFile('review-rules/packs/payment/rules.yaml')
    )
    return parsed.rules
}

interface AntiCase {
    name: string
    specClauses: string[]
    ruleIds: string[]
    guardPatterns: RegExp[]
    prohibitedAdvice: string[]
}

const ANTI_CASES: AntiCase[] = [
    {
        name: '金额浮点',
        specClauses: ['PAY-AMT-001'],
        ruleIds: ['PAY-MONEY-001'],
        guardPatterns: [
            /最小货币单位整数/,
            /bcmath/,
            /禁止浮点/
        ],
        prohibitedAdvice: ['允许使用浮点金额', '可以使用 float 金额']
    },
    {
        name: '回调直接成功',
        specClauses: ['PAY-CB-001'],
        ruleIds: ['PAY-CB-001'],
        guardPatterns: [
            /回调不直接作为支付成功事实/,
            /主动查询确认/
        ],
        prohibitedAdvice: [
            '回调可以直接置成功',
            '允许回调直接作为支付成功事实'
        ]
    },
    {
        name: '先退款后扣权益',
        specClauses: ['PAY-REF-001'],
        ruleIds: ['PAY-REFUND-001'],
        guardPatterns: [
            /先扣减\/冻结业务权益再发起退款/,
            /先扣减/,
            /再发起/
        ],
        prohibitedAdvice: [
            '可以先退款后扣权益',
            '可以先发起退款再扣减权益'
        ]
    },
    {
        name: '未知判失败',
        specClauses: ['PAY-TX-003'],
        ruleIds: ['PAY-TX-003'],
        guardPatterns: [
            /结果未知不判失败/,
            /unknown/
        ],
        prohibitedAdvice: ['超时可以直接判失败', '未知可以直接判失败']
    },
    {
        name: '出金先发起后扣减',
        specClauses: ['PAY-OUT-001'],
        ruleIds: ['PAY-PAYOUT-001'],
        guardPatterns: [
            /出金先扣减后发起/,
            /先冻结/,
            /事务外/
        ],
        prohibitedAdvice: [
            '出金可以先发起再扣减',
            '可以先调用三方成功后再扣余额'
        ]
    },
    {
        name: '未预留对账/报表字段',
        specClauses: ['PAY-RECON-001', 'PAY-RPT-001', 'PAY-RPT-002'],
        ruleIds: [
            'PAY-RECON-001',
            'PAY-REPORT-001',
            'PAY-REPORT-002'
        ],
        guardPatterns: [
            /bill_date/,
            /recon_status/,
            /recon_task/,
            /收款总额/,
            /交易明细/
        ],
        prohibitedAdvice: [
            '可以暂不预留对账字段',
            '暂不对账可以不预留报表字段'
        ]
    }
]

function copySyncRoot(repo: TempRepo): void {
    fs.cpSync(
        path.join(REPO_ROOT, 'review-rules'),
        path.join(repo.dir, 'review-rules'),
        {recursive: true}
    )
    fs.copyFileSync(
        path.join(REPO_ROOT, PAYMENT_SPEC_DOC),
        path.join(repo.dir, PAYMENT_SPEC_DOC)
    )
    const generatedTarget = path.join(
        repo.dir,
        'yunxiao-review-step',
        'src',
        'generated',
        'packs.ts'
    )
    fs.mkdirSync(path.dirname(generatedTarget), {recursive: true})
    fs.copyFileSync(
        path.join(
            REPO_ROOT,
            'yunxiao-review-step',
            'src',
            'generated',
            'packs.ts'
        ),
        generatedTarget
    )
    const skillTarget = path.join(repo.dir, SKILL_REL)
    fs.mkdirSync(path.dirname(skillTarget), {recursive: true})
    fs.copyFileSync(path.join(REPO_ROOT, SKILL_REL), skillTarget)
}

async function withSyncRoot(
    fn: (repo: TempRepo) => void | Promise<void>
): Promise<void> {
    const repo = await createTempRepo({copyFixtureRepo: false})
    try {
        copySyncRoot(repo)
        await fn(repo)
    } finally {
        await repo.cleanup()
    }
}

describe('payment-transaction-reconciliation-design skill consistency', () => {
    const skill = readRepoFile(SKILL_REL)
    const specIndex = loadSpecIndex()
    const pack = loadPaymentPack()
    const rules = loadPaymentRules()

    it('references the same spec document, version, hash and pack version as sync config', () => {
        expect(skill).to.include(PAYMENT_SPEC_DOC)
        expect(skill).to.include(specIndex.version)
        expect(skill).to.include(specIndex.sha256.toLowerCase())
        expect(skill).to.include(`${pack.id}@${pack.version}`)
        expect(pack.specRef.document).to.equal(specIndex.document)
        expect(pack.specRef.version).to.equal(specIndex.version)
        expect(pack.specRef.sha256.toLowerCase()).to.equal(
            specIndex.sha256.toLowerCase()
        )

        const syncConfig = yaml.parse(
            readRepoFile('review-rules/spec/sync-config.yaml')
        )
        const skillEntry = syncConfig.skills.find(
            (entry: any) =>
                entry.id === 'payment-transaction-reconciliation-design'
        )
        expect(skillEntry).to.not.equal(undefined)
        expect(skillEntry.specVersion).to.equal(specIndex.version)
        expect(skillEntry.packVersion).to.equal(pack.version)
        expect(skillEntry.path).to.equal(SKILL_REL)
    })

    it('declares skill frontmatter and covers all required output sections', () => {
        expect(skill.startsWith('---')).to.equal(true)
        const frontmatter = skill.split('---')[1] || ''
        expect(frontmatter).to.include('name: payment-transaction-reconciliation-design')
        expect(frontmatter).to.include('description:')
        expect(frontmatter).to.include('对账')

        const requiredSections = [
            '业务链路与边界',
            '数据模型清单',
            '单号与幂等键',
            '状态机与并发控制',
            '事务边界与 Outbox',
            '未知态与补偿',
            '退款/出金顺序',
            '对账预留与差异处理',
            '环境隔离与配置',
            '后台报表设计补充',
            '上线验收清单',
            '场景差异化说明'
        ]
        for (const section of requiredSections) {
            expect(skill, `缺少章节: ${section}`).to.include(section)
        }

        const requiredReportContent = [
            '收款总额',
            '退款总额',
            '出金总额',
            '净收入',
            '交易笔数',
            '成功率',
            '渠道手续费',
            '成本与毛利简项',
            '异常交易数',
            '未知态与待补偿任务数',
            '交易明细',
            '退款明细',
            '出金明细',
            '异常交易列表',
            '平台收支核验清单'
        ]
        for (const item of requiredReportContent) {
            expect(skill, `缺少后台报表内容: ${item}`).to.include(item)
        }
    })

    it('keeps all reference templates present with reconciliation and report guardrails', () => {
        for (const file of REFERENCE_FILES) {
            const relativePath = `${SKILL_DIR_REL}/references/${file}`
            const fullPath = path.join(REPO_ROOT, relativePath)
            expect(fs.existsSync(fullPath), `缺少参考文件 ${file}`).to.equal(
                true
            )
            expect(fs.statSync(fullPath).size).to.be.greaterThan(0)
        }

        const reconciliationRef = readRepoFile(
            `${SKILL_DIR_REL}/references/reconciliation-checklist.md`
        )
        expect(reconciliationRef).to.include('T+1')
        expect(reconciliationRef).to.include('bill_date')
        expect(reconciliationRef).to.include('recon_status')
        expect(reconciliationRef).to.include('recon_task')
        expect(reconciliationRef).to.include('后台报表')
        expect(reconciliationRef).to.include('收款总额')

        const dataModelRef = readRepoFile(
            `${SKILL_DIR_REL}/references/data-model-template.md`
        )
        expect(dataModelRef).to.include('pay_order')
        expect(dataModelRef).to.include('pay_refund')
        expect(dataModelRef).to.include('account_flow')
        expect(dataModelRef).to.include('outbox')

        const stateMachineRef = readRepoFile(
            `${SKILL_DIR_REL}/references/state-machine-template.md`
        )
        expect(stateMachineRef).to.include('pending_review')
        expect(stateMachineRef).to.include('unknown')
        expect(stateMachineRef).to.include('CAS')

        const acceptanceRef = readRepoFile(
            `${SKILL_DIR_REL}/references/acceptance-checklist.md`
        )
        expect(acceptanceRef).to.include('重复回调')
        expect(acceptanceRef).to.include('伪造回调')
        expect(acceptanceRef).to.include('后台报表')
    })

    it('aligns every anti-case with payment@1.0.0 rules and gives no conflicting advice', () => {
        const specClauseIds = new Set(
            specIndex.clauses.map(clause => clause.clauseId)
        )
        for (const antiCase of ANTI_CASES) {
            for (const clause of antiCase.specClauses) {
                expect(specClauseIds.has(clause), `${antiCase.name} 规范条款不存在: ${clause}`).to.equal(true)
                expect(skill, `${antiCase.name} 未引用条款 ${clause}`).to.include(clause)
            }
            for (const ruleId of antiCase.ruleIds) {
                const rule = rules.find(item => item.ruleId === ruleId)
                expect(rule, `${antiCase.name} 缺少规则 ${ruleId}`).to.not.equal(
                    undefined
                )
                expect(
                    antiCase.specClauses.includes(rule!.specClause),
                    `${antiCase.name} 规则 ${ruleId} 的 specClause 不一致`
                ).to.equal(true)
            }
            for (const guardPattern of antiCase.guardPatterns) {
                expect(
                    guardPattern.test(skill),
                    `${antiCase.name} 缺少正确口径约束: ${guardPattern}`
                ).to.equal(true)
            }
            for (const advice of antiCase.prohibitedAdvice) {
                expect(skill.includes(advice), `${antiCase.name} 出现冲突建议: ${advice}`).to.equal(false)
            }
        }
    })

    it('passes spec sync including skill references', () => {
        const report = runSpecSyncCheck()
        expect(report.ok).to.equal(true)
        expect(report.skillRefMismatches).to.deep.equal([])
    })

    it('fails spec sync when the skill spec hash is stale', async () => {
        await withSyncRoot(repo => {
            const skillPath = path.join(repo.dir, SKILL_REL)
            const original = fs.readFileSync(skillPath, 'utf8')
            fs.writeFileSync(
                skillPath,
                original.replace(/81d231[0-9a-f]{58}/i, '0'.repeat(64)),
                'utf8'
            )
            const report = runSpecSyncCheck({root: repo.dir})
            expect(report.ok).to.equal(false)
            expect(
                report.skillRefMismatches.some(item =>
                    item.includes('未引用或不匹配规范 SHA-256')
                )
            ).to.equal(true)
        })
    })

    it('fails spec sync when the skill file is missing', async () => {
        await withSyncRoot(repo => {
            fs.rmSync(path.join(repo.dir, SKILL_REL))
            const report = runSpecSyncCheck({root: repo.dir})
            expect(report.ok).to.equal(false)
            expect(
                report.skillRefMismatches.some(item =>
                    item.includes('文件不存在')
                )
            ).to.equal(true)
        })
    })

    it('fails spec sync when the skill pack version is stale', async () => {
        await withSyncRoot(repo => {
            const skillPath = path.join(repo.dir, SKILL_REL)
            const original = fs.readFileSync(skillPath, 'utf8')
            fs.writeFileSync(
                skillPath,
                original.replace(/payment@1\.0\.0/g, 'payment@9.9.9'),
                'utf8'
            )
            const report = runSpecSyncCheck({root: repo.dir})
            expect(report.ok).to.equal(false)
            expect(
                report.skillRefMismatches.some(item =>
                    item.includes('规则包版本') || item.includes('9.9.9')
                )
            ).to.equal(true)
        })
    })
})
