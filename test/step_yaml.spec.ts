import {expect} from 'chai'
import * as fs from 'fs'
import * as path from 'path'
import {parse} from 'yaml'
import {parseParams, redactParams} from '../src/params'

interface StepItem {
    label?: string
    name?: string
    type?: string
    value?: unknown
    description?: string
    showCondition?: string
    required?: boolean
    datasource?: Array<{label?: string; value?: string}>
}

interface StepDefinition {
    apiVersion?: string
    kind?: string
    id?: string
    sign?: string
    name?: string
    description?: string
    helpUrl?: string
    image?: string
    execution?: {executor?: string; main?: string}
    items?: StepItem[]
}

function loadStepYaml(): StepDefinition {
    const filePath = path.resolve(__dirname, '../step.yaml')
    return parse(fs.readFileSync(filePath, 'utf8')) as StepDefinition
}

function itemByName(step: StepDefinition, name: string): StepItem {
    const found = (step.items ?? []).find(item => item.name === name)
    expect(found, `missing step item ${name}`).to.not.equal(undefined)
    return found as StepItem
}

describe('step.yaml UI variables', () => {
    it('declares valid step metadata and entry execution', () => {
        const step = loadStepYaml()
        expect(step.apiVersion).to.match(/^v2$/i)
        expect(step.kind).to.equal('DefaultJob')
        expect(step.id).to.match(/^[A-Z][A-Za-z0-9_]*$/)
        expect(step.sign).to.equal(step.id)
        expect(step.name).to.equal('支付规范 AI 代码审查')
        expect(step.description).to.include('人工决策')
        expect(step.helpUrl).to.match(/^https:\/\//)
        expect(step.execution).to.deep.equal({
            executor: 'node',
            main: 'dist/index.js'
        })
        expect(step.image).to.equal('node:18')
    })

    it('gives every item a label, unique name, valid type and description', () => {
        const step = loadStepYaml()
        const items = step.items ?? []
        expect(items.length).to.be.greaterThan(20)
        const validTypes = [
            'input',
            'password',
            'textarea',
            'select',
            'checkbox'
        ]
        const names = new Set<string>()
        for (const item of items) {
            expect(item.label, 'label').to.be.a('string').and.not.equal('')
            expect(item.name, 'name').to.match(/^[A-Za-z_-]+$/)
            expect(names.has(item.name as string)).to.equal(false)
            names.add(item.name as string)
            expect(item.type, `type of ${item.name}`).to.be.oneOf(validTypes)
            expect(item.description, `description of ${item.name}`)
                .to.be.a('string')
                .and.not.equal('')
        }
    })

    it('keeps select defaults inside their declared datasource options', () => {
        const step = loadStepYaml()
        for (const item of step.items ?? []) {
            if (item.type !== 'select') {
                continue
            }
            const options = (item.datasource ?? []).map(option => option.value)
            expect(options.length, `datasource of ${item.name}`).to.be.greaterThan(0)
            for (const option of item.datasource ?? []) {
                expect(option.label).to.be.a('string').and.not.equal('')
                expect(option.value).to.be.a('string').and.not.equal('')
            }
            expect(options, `default value of ${item.name}`).to.include(item.value)
        }
    })

    it('marks secret parameters as password fields with private variable guidance', () => {
        const step = loadStepYaml()
        const passwordItems = (step.items ?? []).filter(
            item => item.type === 'password'
        )
        expect(passwordItems.map(item => item.name)).to.deep.equal([
            'dashscopeApikey',
            'yunxiaoToken'
        ])
        const modelKey = itemByName(step, 'dashscopeApikey')
        expect(modelKey.label).to.include('可选')
        expect(modelKey.description).to.include('可选')
        expect(modelKey.description).to.include('${BAILIAN_APIKEY}')
        expect(modelKey.description).to.include('BAILIAN_APIKEY')
        expect(modelKey.description).to.include('优先')
        expect(modelKey.description).to.include('回退')
        expect(modelKey.value).to.equal(undefined)
        expect(modelKey.required).to.not.equal(true)
        const yunxiaoToken = itemByName(step, 'yunxiaoToken')
        expect(yunxiaoToken.label).to.include('可选')
        expect(yunxiaoToken.description).to.include('可选')
        expect(yunxiaoToken.description).to.include('${YUNXIAO_TOKEN}')
        expect(yunxiaoToken.description).to.include('YUNXIAO_TOKEN')
        expect(yunxiaoToken.description).to.include('优先')
        expect(yunxiaoToken.description).to.include('回退')
        expect(yunxiaoToken.value).to.equal(undefined)
        expect(yunxiaoToken.required).to.not.equal(true)
    })

    it('documents optional compatibility input variables without requiring them', () => {
        const step = loadStepYaml()
        for (const item of step.items ?? []) {
            expect(item.required, `required of ${item.name}`).to.not.equal(true)
        }
        const llmPrompt = itemByName(step, 'llmChatPrompt')
        expect(llmPrompt.label).to.include('可选')
        expect(llmPrompt.description).to.include('可选')
        expect(llmPrompt.description).to.include('建议留空')
        expect(llmPrompt.description).to.include('规则包提示词')
        expect(llmPrompt.value).to.equal('')
        const ignorePaths = itemByName(step, 'ignorePaths')
        expect(ignorePaths.label).to.include('可选')
        expect(ignorePaths.description).to.include('可选')
        expect(ignorePaths.description).to.include('reviews.ignores')
        expect(ignorePaths.value).to.equal('')
        const knowledgePaths = itemByName(step, 'knowledgePaths')
        expect(knowledgePaths.label).to.include('可选')
        expect(knowledgePaths.description).to.include('可选')
        expect(knowledgePaths.description).to.include('自动发现清单')
        expect(knowledgePaths.value).to.equal('')
    })

    it('resolves secret variables from step input with pipeline env fallback and redaction', () => {
        const direct = parseParams({
            yunxiaoToken: 'step-token',
            dashscopeApikey: 'step-key',
            YUNXIAO_TOKEN: 'env-token',
            BAILIAN_APIKEY: 'env-key'
        } as NodeJS.ProcessEnv)
        expect(direct.yunxiaoToken).to.equal('step-token')
        expect(direct.dashscopeApikey).to.equal('step-key')

        const placeholderFallback = parseParams({
            yunxiaoToken: '${YUNXIAO_TOKEN}',
            dashscopeApikey: ' ${BAILIAN_APIKEY} ',
            YUNXIAO_TOKEN: ' env-token ',
            BAILIAN_APIKEY: 'env-key'
        } as NodeJS.ProcessEnv)
        expect(placeholderFallback.yunxiaoToken).to.equal('env-token')
        expect(placeholderFallback.dashscopeApikey).to.equal('env-key')

        const emptyFallback = parseParams({
            yunxiaoToken: '   ',
            dashscopeApikey: '',
            YUNXIAO_TOKEN: 'env-token',
            BAILIAN_APIKEY: 'env-key'
        } as NodeJS.ProcessEnv)
        expect(emptyFallback.yunxiaoToken).to.equal('env-token')
        expect(emptyFallback.dashscopeApikey).to.equal('env-key')

        const unconfigured = parseParams({
            yunxiaoToken: '${YUNXIAO_TOKEN}',
            dashscopeApikey: '${BAILIAN_APIKEY}'
        } as NodeJS.ProcessEnv)
        expect(unconfigured.yunxiaoToken).to.equal('')
        expect(unconfigured.dashscopeApikey).to.equal('')

        const redacted = redactParams(placeholderFallback)
        expect(redacted.yunxiaoToken).to.equal('***configured***')
        expect(redacted.dashscopeApikey).to.equal('***configured***')
        const serialized = JSON.stringify(redacted)
        expect(serialized).to.not.include('env-token')
        expect(serialized).to.not.include('env-key')
        const redactedUnconfigured = redactParams(unconfigured)
        expect(redactedUnconfigured.yunxiaoToken).to.equal('')
        expect(redactedUnconfigured.dashscopeApikey).to.equal('')
    })

    it('hides advanced tool budget variables when contextMode is single_shot', () => {
        const step = loadStepYaml()
        const names = new Set((step.items ?? []).map(item => item.name))
        const toolItems = [
            'toolMaxCalls',
            'toolMaxReadBytes',
            'toolMaxGlobResults',
            'toolMaxGrepResults'
        ]
        for (const name of toolItems) {
            const item = itemByName(step, name)
            expect(item.showCondition).to.equal('${contextMode} == "auto"')
        }
        for (const item of step.items ?? []) {
            if (!item.showCondition) {
                continue
            }
            const match = /\$\{([A-Za-z_-]+)\}/.exec(item.showCondition)
            expect(match, `showCondition of ${item.name}`).to.not.equal(null)
            expect(names.has((match as RegExpExecArray)[1])).to.equal(true)
        }
    })

    it('exposes configurable runtime variables with safe defaults', () => {
        const step = loadStepYaml()
        expect(itemByName(step, 'modelName').value).to.equal('deepseek-v3')
        expect(itemByName(step, 'aiBaseUrl').value).to.equal(
            'https://dashscope.aliyuncs.com/compatible-mode/v1'
        )
        expect(itemByName(step, 'rulePacks').value).to.equal('payment')
        expect(itemByName(step, 'configPath').value).to.equal(
            '.aliyun/code/code_review.yaml'
        )
        expect(itemByName(step, 'ignorePaths').value).to.equal('')
        expect(itemByName(step, 'contextMode').value).to.equal('auto')
        expect(itemByName(step, 'infraFailureMode').value).to.equal(
            'mark_unavailable'
        )
        expect(itemByName(step, 'includePreexisting').value).to.equal(false)
        expect(itemByName(step, 'dedupeComments').value).to.equal(true)
        expect(itemByName(step, 'concurrency').value).to.equal('5')
    })

    it('applies runtime variable overrides from environment without code changes', () => {
        const params = parseParams({
            rulePacks: 'payment,privacy-security',
            ignorePaths: 'vendor/\n**/*.log',
            contextMode: 'single_shot',
            infraFailureMode: 'fail_step',
            modelName: 'qwen-max',
            concurrency: '3',
            includePreexisting: 'true',
            dedupeComments: 'false'
        } as NodeJS.ProcessEnv)
        expect(params.rulePacks).to.deep.equal([
            'payment',
            'privacy-security'
        ])
        expect(params.ignorePaths).to.deep.equal(['vendor/', '**/*.log'])
        expect(params.contextMode).to.equal('single_shot')
        expect(params.infraFailureMode).to.equal('fail_step')
        expect(params.modelName).to.equal('qwen-max')
        expect(params.concurrency).to.equal(3)
        expect(params.includePreexisting).to.equal(true)
        expect(params.dedupeComments).to.equal(false)
    })

    it('contains no literal secret values', () => {
        const raw = fs.readFileSync(path.resolve(__dirname, '../step.yaml'), 'utf8')
        expect(raw).to.not.match(/sk-[A-Za-z0-9]{10,}/)
        expect(raw).to.not.match(/Bearer\s+[A-Za-z0-9._-]{10,}/)
    })
})
