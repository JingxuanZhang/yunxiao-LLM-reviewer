import * as crypto from 'crypto'
import {GENERATED_PACKS} from './generated/packs'
import {matchGlobPattern, normalizeRepoPath} from './ignore'
import type {
    ChangedFile,
    PathInstruction,
    ReviewTarget,
    RuleDefinition,
    RulePack,
    TargetMatch
} from './types'
import {configError} from './util/errors'

const REQUIRED_PROMPT_HEADINGS = [
    '## 1. 角色与边界',
    '## 2. 适用范围与触发',
    '## 3. 规则条款',
    '## 4. 风险等级定义',
    '## 5. 输出契约',
    '## 6. 禁止事项与不确定性',
    '## 7. 规范引用'
]
const SEVERITIES = ['high', 'medium', 'low', 'info']
const OUTPUT_CONTRACT = 'review-finding/v1'

function sha256(content: string): string {
    return crypto.createHash('sha256').update(content).digest('hex')
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0
}

export function validateRulePack(pack: unknown): string[] {
    const issues: string[] = []
    if (typeof pack !== 'object' || pack === null) {
        return ['规则包必须是对象']
    }
    const p = pack as Record<string, unknown>
    if (!isNonEmptyString(p.id) || !/^[a-z][a-z0-9-]*$/.test(String(p.id))) {
        issues.push(`规则包 id 非法: ${String(p.id)}`)
    }
    if (
        !isNonEmptyString(p.version) ||
        !/^\d+\.\d+\.\d+$/.test(String(p.version))
    ) {
        issues.push(`规则包 version 非法: ${String(p.version)}`)
    }
    if (!isNonEmptyString(p.displayName)) {
        issues.push('规则包 displayName 必须是非空字符串')
    }
    if (p.outputContract !== OUTPUT_CONTRACT) {
        issues.push(
            `规则包 outputContract 必须为 ${OUTPUT_CONTRACT}: ${String(
                p.outputContract
            )}`
        )
    }
    if (!Array.isArray(p.severityScale) || p.severityScale.length === 0) {
        issues.push('规则包 severityScale 必须是非空数组')
    } else if (
        p.severityScale.some(
            item => typeof item !== 'string' || !SEVERITIES.includes(item)
        )
    ) {
        issues.push('规则包 severityScale 包含非法等级')
    }
    const specRef = p.specRef as Record<string, unknown> | undefined
    if (!specRef || typeof specRef !== 'object') {
        issues.push('规则包缺少 specRef')
    } else {
        if (!isNonEmptyString(specRef.document)) {
            issues.push('规则包 specRef.document 必须是非空字符串')
        }
        if (!isNonEmptyString(specRef.version)) {
            issues.push('规则包 specRef.version 必须是非空字符串')
        }
        if (
            !isNonEmptyString(specRef.sha256) ||
            !/^[a-fA-F0-9]{64}$/.test(String(specRef.sha256))
        ) {
            issues.push('规则包 specRef.sha256 必须是 64 位十六进制字符串')
        }
    }
    const triggers = p.triggers as Record<string, unknown> | undefined
    if (!triggers || typeof triggers !== 'object') {
        issues.push('规则包缺少 triggers')
    } else {
        const pathGlobs = Array.isArray(triggers.pathGlobs)
            ? triggers.pathGlobs
            : []
        const contentKeywords = Array.isArray(triggers.contentKeywords)
            ? triggers.contentKeywords
            : []
        if (pathGlobs.length === 0 && contentKeywords.length === 0) {
            issues.push('规则包 triggers 至少需要一个 pathGlobs 或 contentKeywords')
        }
    }
    if (!isNonEmptyString(p.promptBody)) {
        issues.push('规则包缺少嵌入的 promptBody')
    } else {
        const promptBody = String(p.promptBody)
        for (const heading of REQUIRED_PROMPT_HEADINGS) {
            if (!promptBody.split('\n').some(line => line.trim() === heading)) {
                issues.push(`规则包 promptBody 缺少必需章节: ${heading}`)
            }
        }
        if (isNonEmptyString(p.promptHash)) {
            const actualHash = sha256(promptBody)
            if (actualHash !== p.promptHash) {
                issues.push(
                    `规则包 promptHash 与 promptBody 不一致: ${p.promptHash} vs ${actualHash}`
                )
            }
        } else {
            issues.push('规则包缺少 promptHash')
        }
    }
    if (!Array.isArray(p.rules) || p.rules.length === 0) {
        issues.push('规则包 rules 必须是非空数组')
    } else {
        const seen = new Set<string>()
        const promptBody = typeof p.promptBody === 'string' ? p.promptBody : ''
        const severityScale = Array.isArray(p.severityScale)
            ? (p.severityScale as string[])
            : []
        for (const [index, rawRule] of p.rules.entries()) {
            const rule = rawRule as Record<string, unknown>
            const prefix = `rules[${index}]`
            if (!rule || typeof rule !== 'object') {
                issues.push(`${prefix} 必须是对象`)
                continue
            }
            if (!isNonEmptyString(rule.ruleId)) {
                issues.push(`${prefix}.ruleId 必须是非空字符串`)
            } else {
                if (seen.has(rule.ruleId)) {
                    issues.push(`规则包内 ruleId 重复: ${rule.ruleId}`)
                }
                seen.add(rule.ruleId)
                if (!promptBody.includes(`### ${rule.ruleId} `)) {
                    issues.push(
                        `规则 ${rule.ruleId} 未出现在 promptBody 规则条款中`
                    )
                }
            }
            if (
                !isNonEmptyString(rule.specClause) ||
                !/^[A-Za-z][A-Za-z0-9_-]*$/.test(String(rule.specClause))
            ) {
                issues.push(`${prefix}.specClause 非法: ${String(rule.specClause)}`)
            }
            if (
                !isNonEmptyString(rule.defaultRisk) ||
                !severityScale.includes(rule.defaultRisk)
            ) {
                issues.push(
                    `${prefix}.defaultRisk 必须属于 severityScale: ${String(
                        rule.defaultRisk
                    )}`
                )
            }
            if (!isNonEmptyString(rule.title)) {
                issues.push(`${prefix}.title 必须是非空字符串`)
            }
            if (!isNonEmptyString(rule.ruleText)) {
                issues.push(`${prefix}.ruleText 必须是非空字符串`)
            }
            if (!isNonEmptyString(rule.why)) {
                issues.push(`${prefix}.why 必须是非空字符串`)
            }
        }
    }
    return issues
}

export function loadEmbeddedPacks(): RulePack[] {
    const rawPacks = GENERATED_PACKS as unknown as Array<Record<string, unknown>>
    const issues: string[] = []
    for (const pack of rawPacks) {
        issues.push(...validateRulePack(pack))
    }
    if (issues.length > 0) {
        throw configError(`嵌入规则包校验失败: ${issues.join('; ')}`)
    }
    return JSON.parse(JSON.stringify(GENERATED_PACKS)) as RulePack[]
}

export function listAvailablePackIds(packs?: RulePack[]): string[] {
    const list = packs ?? loadEmbeddedPacks()
    return list.map(pack => pack.id)
}

export function getEnabledPacks(
    ids: string[],
    packs?: RulePack[]
): RulePack[] {
    const allPacks = packs ?? loadEmbeddedPacks()
    const byId = new Map(allPacks.map(pack => [pack.id, pack]))
    const result: RulePack[] = []
    const seen = new Set<string>()
    for (const id of ids) {
        const trimmed = id.trim()
        if (!trimmed || seen.has(trimmed)) {
            continue
        }
        const pack = byId.get(trimmed)
        if (!pack) {
            throw configError(
                `未知规则包 ID: ${trimmed}；可用规则包: ${Array.from(
                    byId.keys()
                ).join(', ')}`
            )
        }
        seen.add(trimmed)
        result.push(pack)
    }
    return result
}

export function getFileDiffText(file: ChangedFile): string {
    return (file.hunks ?? []).map(hunk => hunk.diff).join('\n')
}

function contentContainsKeyword(content: string, keyword: string): boolean {
    if (!keyword) {
        return false
    }
    return content.toLowerCase().includes(keyword.toLowerCase())
}

function matchPackTrigger(
    pack: RulePack,
    filePath: string,
    content: string
): {matched: boolean; match?: TargetMatch} {
    const triggers = pack.triggers ?? {pathGlobs: [], contentKeywords: []}
    for (const glob of triggers.pathGlobs ?? []) {
        if (matchGlobPattern(filePath, glob)) {
            return {matched: true, match: {packId: pack.id, reason: 'path', pattern: glob}}
        }
    }
    for (const keyword of triggers.contentKeywords ?? []) {
        if (contentContainsKeyword(content, keyword)) {
            return {
                matched: true,
                match: {packId: pack.id, reason: 'keyword', pattern: keyword}
            }
        }
    }
    return {matched: false}
}

export function isFileInPackScope(pack: RulePack, filePath: string): boolean {
    const scope = pack.scope
    if (!scope) {
        return true
    }
    const includeGlobs = scope.includeGlobs ?? []
    const excludeGlobs = scope.excludeGlobs ?? []
    if (includeGlobs.length > 0) {
        if (!includeGlobs.some(glob => matchGlobPattern(filePath, glob))) {
            return false
        }
    }
    if (excludeGlobs.some(glob => matchGlobPattern(filePath, glob))) {
        return false
    }
    return true
}

export interface DetermineTargetsOptions {
    contents?: Map<string, string>
}

export function determineReviewTargets(
    changedFiles: ChangedFile[],
    packs: RulePack[],
    pathInstructions: PathInstruction[] = [],
    options: DetermineTargetsOptions = {}
): ReviewTarget[] {
    const packById = new Map(packs.map(pack => [pack.id, pack]))
    const packOrder = new Map(packs.map((pack, index) => [pack.id, index]))

    const findPathInstructionMatches = (
        filePath: string
    ): Map<string, TargetMatch> => {
        const matches = new Map<string, TargetMatch>()
        for (const instruction of pathInstructions) {
            if (!matchGlobPattern(filePath, instruction.path)) {
                continue
            }
            for (const packId of Object.keys(instruction.instructions)) {
                if (!packById.has(packId)) {
                    continue
                }
                if (!matches.has(packId)) {
                    matches.set(packId, {
                        packId,
                        reason: 'path',
                        pattern: `path_instructions:${instruction.path}`
                    })
                }
            }
        }
        return matches
    }

    return changedFiles.map(file => {
        const fileName = normalizeRepoPath(file.fileName)
        if (file.changeType === 'deleted' || file.changeType === 'binary') {
            return {
                fileName,
                candidatePacks: [],
                matchedBy: [],
                inScope: false,
                willReview: false,
                skipReason: 'deleted_or_binary'
            }
        }
        if (file.ignored) {
            return {
                fileName,
                candidatePacks: [],
                matchedBy: [],
                inScope: false,
                willReview: false,
                skipReason: 'ignored'
            }
        }
        const content =
            options.contents?.get(file.fileName) ??
            options.contents?.get(fileName) ??
            getFileDiffText(file)
        const pathInstructionMatches = findPathInstructionMatches(fileName)
        const matchedBy: TargetMatch[] = []
        let anyTrigger = false
        let outOfScope = false
        const candidatePacks: string[] = []

        for (const pack of packs) {
            let match = pathInstructionMatches.get(pack.id)
            if (!match) {
                const trigger = matchPackTrigger(pack, fileName, content)
                if (trigger.matched) {
                    match = trigger.match
                }
            }
            if (!match) {
                continue
            }
            anyTrigger = true
            const inScope = isFileInPackScope(pack, fileName)
            if (!inScope) {
                outOfScope = true
                continue
            }
            if (!candidatePacks.includes(pack.id)) {
                candidatePacks.push(pack.id)
                matchedBy.push(match)
            }
        }

        candidatePacks.sort(
            (a, b) => (packOrder.get(a) ?? 0) - (packOrder.get(b) ?? 0)
        )
        const inScope = candidatePacks.length > 0
        const willReview = inScope
        let skipReason: ReviewTarget['skipReason']
        if (!willReview) {
            if (outOfScope && anyTrigger) {
                skipReason = 'out_of_scope'
            } else {
                skipReason = 'no_trigger'
            }
        }
        return {
            fileName,
            candidatePacks,
            matchedBy,
            inScope,
            willReview,
            skipReason
        }
    })
}

export interface RuleRoutingResult {
    selected: RuleDefinition[]
    catalog: RuleDefinition[]
}

export function routeRulesForFile(
    pack: RulePack,
    filePath: string,
    content: string,
    options: {groups?: string[]} = {}
): RuleRoutingResult {
    const rules = pack.rules ?? []
    const selected: RuleDefinition[] = []
    const catalog: RuleDefinition[] = []
    const groups = new Set(options.groups ?? [])
    for (const rule of rules) {
        const triggers = rule.triggers
        if (!triggers) {
            selected.push(rule)
            continue
        }
        let matched = false
        for (const glob of triggers.pathGlobs ?? []) {
            if (matchGlobPattern(filePath, glob)) {
                matched = true
                break
            }
        }
        if (!matched) {
            for (const keyword of triggers.contentKeywords ?? []) {
                if (contentContainsKeyword(content, keyword)) {
                    matched = true
                    break
                }
            }
        }
        if (!matched && groups.size > 0) {
            matched = (triggers.groups ?? []).some(group => groups.has(group))
        }
        const hasPathOrKeyword =
            (triggers.pathGlobs?.length ?? 0) > 0 ||
            (triggers.contentKeywords?.length ?? 0) > 0
        if (!matched && !hasPathOrKeyword && (triggers.groups?.length ?? 0) === 0) {
            matched = true
        }
        if (matched) {
            selected.push(rule)
        } else {
            catalog.push(rule)
        }
    }
    return {selected, catalog}
}
