import * as crypto from 'crypto'
import {summarizeToolTrace} from './context_builder'
import type {
    Confidence,
    ReviewFinding,
    ReviewReport,
    ReviewRun,
    RuleDefinition,
    RulePack,
    Severity,
    SkippedFileSummary
} from './types'
import {redactText} from './util/logger'

export const HUMAN_DECISION_NOTICE =
    '以上风险等级与意见均为 AI 建议，最终是否合并及风险接受由人工评审人决定。'

export const RISK_LABELS: Record<Severity, string> = {
    high: '高危资金风险',
    medium: '中危规范偏离',
    low: '低风险建议',
    info: '信息提示'
}

const SEVERITY_ORDER: Severity[] = ['high', 'medium', 'low', 'info']

export function riskLabel(level: Severity | string | undefined): string {
    if (level === 'high' || level === 'medium' || level === 'low' || level === 'info') {
        return RISK_LABELS[level]
    }
    return String(level ?? '信息提示')
}

export function confidenceLabel(value: string | undefined): string {
    if (value === 'high') {
        return '高'
    }
    if (value === 'medium') {
        return '中'
    }
    if (value === 'low') {
        return '低'
    }
    return '未提供'
}

export function sha1Hex(content: string): string {
    return crypto.createHash('sha1').update(content).digest('hex')
}

export function computeFindingId(
    packId: string,
    file: string,
    line: number,
    ruleId: string,
    summary: string
): string {
    return sha1Hex(`${packId}|${file}|${line}|${ruleId}|${summary}`)
}

export function sanitizeFindingText(text: string): {
    text: string
    redacted: boolean
} {
    if (typeof text !== 'string') {
        return {text: '', redacted: false}
    }
    const sanitized = redactText(text)
    return {text: sanitized, redacted: sanitized !== text}
}

export interface NormalizeFindingsContext {
    pack: RulePack
    filePath: string
    addedLineNumbers: Iterable<number>
    includePreexisting: boolean
    packIdOverride?: string
}

export interface NormalizeFindingsResult {
    findings: ReviewFinding[]
    warnings: string[]
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0
}

export function normalizeFindings(
    drafts: unknown[],
    context: NormalizeFindingsContext
): NormalizeFindingsResult {
    const findings: ReviewFinding[] = []
    const warnings: string[] = []
    const addedLines = new Set<number>(context.addedLineNumbers)
    const severityScale = new Set(
        (context.pack.severityScale ?? SEVERITY_ORDER) as string[]
    )
    const ruleById = new Map<string, RuleDefinition>(
        (context.pack.rules ?? []).map(rule => [rule.ruleId, rule])
    )
    const seenIds = new Set<string>()
    const seenLocations = new Set<string>()

    drafts.forEach((draft, index) => {
        if (!draft || typeof draft !== 'object') {
            warnings.push(`findings[${index}] 不是对象，已丢弃`)
            return
        }
        const raw = draft as Record<string, unknown>
        const ruleId = typeof raw.ruleId === 'string' ? raw.ruleId.trim() : ''
        const riskLevel = String(raw.riskLevel ?? '')
        const line = typeof raw.line === 'number' ? raw.line : Number(raw.line)
        const summary = typeof raw.summary === 'string' ? raw.summary.trim() : ''
        const reason = typeof raw.reason === 'string' ? raw.reason.trim() : ''
        const suggestion =
            typeof raw.suggestion === 'string' ? raw.suggestion.trim() : ''

        if (!ruleId || !riskLevel || !summary || !reason || !suggestion) {
            warnings.push(
                `findings[${index}] 缺少必填字段（ruleId/riskLevel/summary/reason/suggestion），已丢弃`
            )
            return
        }
        if (
            !['high', 'medium', 'low', 'info'].includes(riskLevel) ||
            !severityScale.has(riskLevel)
        ) {
            warnings.push(
                `findings[${index}] riskLevel 不在启用包 severityScale 内: ${riskLevel}，已丢弃`
            )
            return
        }
        if (!Number.isInteger(line) || line <= 0) {
            warnings.push(
                `findings[${index}] line 不是正整数: ${String(raw.line)}，已丢弃`
            )
            return
        }
        const origin = addedLines.has(line) ? 'introduced' : 'pre_existing'
        if (origin === 'pre_existing' && !context.includePreexisting) {
            warnings.push(
                `finding ${ruleId} 位于非新增行(${line})，按存量历史问题过滤`
            )
            return
        }
        const rule = ruleById.get(ruleId)
        const rawSpecRef =
            raw.specRef && typeof raw.specRef === 'object'
                ? (raw.specRef as Record<string, unknown>)
                : {}
        const clause =
            typeof rawSpecRef.clause === 'string' && rawSpecRef.clause.trim()
                ? rawSpecRef.clause.trim()
                : rule?.specClause ?? ruleId
        const confidenceRaw =
            typeof raw.confidence === 'string' ? raw.confidence : undefined
        const confidence: Confidence | undefined =
            confidenceRaw === 'high' ||
            confidenceRaw === 'medium' ||
            confidenceRaw === 'low'
                ? confidenceRaw
                : undefined

        let sanitizedSummary = sanitizeFindingText(summary)
        let sanitizedReason = sanitizeFindingText(reason)
        let sanitizedSuggestion = sanitizeFindingText(suggestion)
        let evidence: string | undefined
        let redacted = false
        if (typeof raw.evidence === 'string' && raw.evidence.trim().length > 0) {
            const sanitizedEvidence = sanitizeFindingText(raw.evidence)
            evidence = sanitizedEvidence.text
            redacted = redacted || sanitizedEvidence.redacted
        }
        redacted =
            redacted ||
            sanitizedSummary.redacted ||
            sanitizedReason.redacted ||
            sanitizedSuggestion.redacted

        let uncertainty =
            typeof raw.uncertainty === 'string' && raw.uncertainty.trim().length > 0
                ? sanitizeFindingText(raw.uncertainty).text
                : ''
        if (redacted) {
            uncertainty = uncertainty
                ? `${uncertainty}；部分内容已脱敏`
                : '证据或原因包含疑似敏感信息，已脱敏，请人工核实'
        }

        const id = computeFindingId(
            context.pack.id,
            context.filePath,
            line,
            ruleId,
            summary
        )
        const locationKey = `${context.filePath}|${line}|${ruleId}`
        if (seenIds.has(id) || seenLocations.has(locationKey)) {
            return
        }
        seenIds.add(id)
        seenLocations.add(locationKey)

        findings.push({
            id,
            packId: context.packIdOverride ?? context.pack.id,
            packVersion: context.pack.version,
            ruleId,
            riskLevel: riskLevel as Severity,
            aiAdvisory: true,
            origin,
            file: context.filePath,
            line,
            summary: sanitizedSummary.text,
            evidence,
            reason: sanitizedReason.text,
            suggestion: sanitizedSuggestion.text,
            specRef: {
                document: context.pack.specRef.document,
                version: context.pack.specRef.version,
                clause
            },
            confidence,
            uncertainty: uncertainty || undefined,
            humanDecision: 'pending'
        })
    })

    return {findings, warnings}
}

export function dedupeFindings(findings: ReviewFinding[]): ReviewFinding[] {
    const seenIds = new Set<string>()
    const seenLocations = new Set<string>()
    const result: ReviewFinding[] = []
    for (const finding of findings) {
        const location = `${finding.packId}|${finding.file}|${finding.line}|${finding.ruleId}`
        if (seenIds.has(finding.id) || seenLocations.has(location)) {
            continue
        }
        seenIds.add(finding.id)
        seenLocations.add(location)
        result.push(finding)
    }
    return result
}

export function countByRisk(findings: ReviewFinding[]): Record<Severity, number> {
    const counts: Record<Severity, number> = {
        high: 0,
        medium: 0,
        low: 0,
        info: 0
    }
    for (const finding of findings) {
        if (finding.riskLevel in counts) {
            counts[finding.riskLevel]++
        }
    }
    return counts
}

export function highestRiskOf(
    counts: Record<Severity, number>
): Severity | null {
    for (const level of SEVERITY_ORDER) {
        if ((counts[level] ?? 0) > 0) {
            return level
        }
    }
    return null
}

export interface BuildReportOptions {
    skippedFiles?: SkippedFileSummary[]
    reviewedFileCount?: number
}

export function buildReport(
    run: ReviewRun,
    options: BuildReportOptions = {}
): ReviewReport {
    const findings = dedupeFindings(run.findings ?? [])
    const countsByRisk = countByRisk(findings)
    const skippedFiles =
        options.skippedFiles ??
        summarizeSkippedFromRun(run)
    const partialErrors = (run.errors ?? []).map(error => ({
        file: error.file,
        category: error.category,
        message: error.message
    }))
    return {
        runId: run.runId,
        status: run.status,
        mrUrl: run.mr?.repoUrl
            ? `${run.mr.repoUrl.replace(/\.git$/, '')}/change/${run.mr.mrLocalId}`
            : '',
        packVersions: run.packVersions ?? [],
        configRefs: run.configRefs ?? [],
        knowledgeRefs: run.knowledgeRefs ?? [],
        ruleDisclosure: run.ruleDisclosure ?? {
            selectedRuleIds: [],
            catalogRuleIds: [],
            loadedOnDemandRuleIds: [],
            truncated: false
        },
        contextSummary: {
            contextModeUsed: run.contextModeUsed ?? 'single_shot',
            toolCalls: (run.toolTrace ?? []).length,
            readBytes: (run.toolTrace ?? []).reduce(
                (sum, entry) =>
                    entry.tool === 'read' || entry.tool === 'load_rules'
                        ? sum + entry.bytes
                        : sum,
                0
            ),
            truncated: (run.toolTrace ?? []).some(
                entry =>
                    entry.status === 'truncated' ||
                    entry.status === 'budget_exhausted'
            ),
            budgetExhausted: (run.toolTrace ?? []).some(
                entry => entry.status === 'budget_exhausted'
            )
        },
        toolTrace: run.toolTrace ?? [],
        countsByRisk,
        highestRisk: highestRiskOf(countsByRisk),
        findings,
        skippedFiles,
        partialErrors,
        humanDecisionNotice: HUMAN_DECISION_NOTICE,
        generatedAt: new Date().toISOString(),
        reviewedFileCount: options.reviewedFileCount
    }
}

function summarizeSkippedFromRun(run: ReviewRun): SkippedFileSummary[] {
    const counts = new Map<string, number>()
    for (const file of run.changedFiles ?? []) {
        if (file.ignored) {
            counts.set('ignored', (counts.get('ignored') ?? 0) + 1)
        } else if (file.changeType === 'deleted' || file.changeType === 'binary') {
            counts.set(
                'deleted_or_binary',
                (counts.get('deleted_or_binary') ?? 0) + 1
            )
        } else if ((file.candidatePacks ?? []).length === 0) {
            counts.set('no_trigger', (counts.get('no_trigger') ?? 0) + 1)
        }
    }
    return Array.from(counts.entries()).map(([reason, count]) => ({
        reason,
        count
    }))
}

export function computeRunKey(
    input: {
        mrLocalId: number | string
        toCommitId: string
        packVersions: Array<{id: string; version: string; effectivePromptHash?: string}>
        findings: Array<{id: string}>
    }
): string {
    const packPart = input.packVersions
        .map(
            pack =>
                `${pack.id}@${pack.version}:${pack.effectivePromptHash ?? ''}`
        )
        .sort()
        .join(',')
    const findingsHash = sha1Hex(
        input.findings
            .map(finding => finding.id)
            .sort()
            .join('|')
    )
    return sha1Hex(
        `${input.mrLocalId}|${input.toCommitId}|${packPart}|${findingsHash}`
    )
}

export interface RenderGlobalSummaryOptions {
    runKey?: string
    reviewedFileCount?: number
}

function formatBytes(bytes: number): string {
    if (bytes < 1024) {
        return `${bytes}B`
    }
    return `${(bytes / 1024).toFixed(1)}KB`
}

export function renderGlobalSummary(
    report: ReviewReport,
    options: RenderGlobalSummaryOptions = {}
): string {
    const counts = report.countsByRisk
    const lines: string[] = [
        '## 🤖 AI 支付规范审查报告（AI 建议）',
        '',
        '> **本报告为 AI 建议，不自动阻断或批准合并；最终合并与风险接受由人工评审人决定。**',
        '',
        `- 审查状态：\`${report.status}\``,
        `- 最高风险建议：${
            report.highestRisk
                ? `${riskLabel(report.highestRisk)}（${counts[report.highestRisk]}）`
                : '无'
        }`,
        `- 风险分布：高危 ${counts.high} · 中危 ${counts.medium} · 低风险 ${counts.low} · 信息 ${counts.info}`
    ]
    if (report.packVersions.length > 0) {
        for (const pack of report.packVersions) {
            lines.push(
                `- 规则包：\`${pack.id}@${pack.version}\`（依据 \`${pack.specRef.document}\` ${pack.specRef.version} sha256 \`${pack.specRef.sha256}\`；生效提示词哈希 \`${pack.effectivePromptHash}\`）`
            )
        }
    }
    for (const ref of report.configRefs) {
        lines.push(
            `- 仓库规则配置：\`${ref.path}\` (sha256: ${ref.sha256})`
        )
    }
    const disclosure = report.ruleDisclosure
    lines.push(
        `- 渐进披露：本轮完整注入规则 ${disclosure.selectedRuleIds.length} 条${
            disclosure.selectedRuleIds.length > 0
                ? `（${disclosure.selectedRuleIds.join(', ')}）`
                : ''
        }；其余 ${disclosure.catalogRuleIds.length} 条仅索引；按需加载 ${
            disclosure.loadedOnDemandRuleIds.length
        } 条${disclosure.truncated ? '；规则已截断' : ''}`
    )
    if (report.knowledgeRefs.length > 0) {
        for (const ref of report.knowledgeRefs) {
            lines.push(
                `- 业务知识：\`${ref.path}\` (sha256: ${
                    ref.sha256 ? ref.sha256.slice(0, 8) : 'missing'
                }, ${formatBytes(ref.originalBytes)}, mode=${
                    ref.mode ?? 'n/a'
                }, status=${ref.status}${ref.truncated ? ', truncated' : ''})`
            )
        }
    } else {
        lines.push('- 业务知识：未加载')
    }
    const ctx = report.contextSummary
    lines.push(
        `- 上下文：\`${ctx.contextModeUsed}\`（工具 ${ctx.toolCalls} 次 / 读取 ${formatBytes(
            ctx.readBytes
        )} / ${
            ctx.budgetExhausted ? '预算已耗尽' : '未耗尽预算'
        }${ctx.truncated ? ' / 存在截断' : ''}）`
    )
    lines.push(
        `- 工具轨迹摘要：${summarizeToolTrace(report.toolTrace ?? [])}`
    )
    const skippedTotal = report.skippedFiles.reduce(
        (sum, item) => sum + item.count,
        0
    )
    const skippedDetail =
        report.skippedFiles.length > 0
            ? `（${report.skippedFiles
                  .map(item => `${item.reason}=${item.count}`)
                  .join(', ')}）`
            : ''
    if (options.reviewedFileCount !== undefined) {
        lines.push(
            `- 覆盖范围：审查 ${options.reviewedFileCount} 个文件；跳过/忽略 ${skippedTotal} 个文件${skippedDetail}`
        )
    } else if (skippedTotal > 0) {
        lines.push(`- 跳过/忽略：${skippedTotal} 个文件${skippedDetail}`)
    }
    if (report.findings.length > 0) {
        const needHuman = report.findings.filter(
            finding =>
                finding.confidence === 'low' ||
                (finding.uncertainty && finding.uncertainty.trim().length > 0)
        ).length
        lines.push(`- 需人工确认：${needHuman} 项（置信度低/上下文不完整）`)
    }
    if (report.status === 'unavailable' || report.partialErrors.length > 0) {
        lines.push('')
        const categories = Array.from(
            new Set(report.partialErrors.map(error => error.category))
        )
        if (report.status === 'unavailable') {
            lines.push(
                `- ⚠️ AI 审查未完成/服务不可用：${
                    categories.join(', ') || 'unknown'
                }；不包含任何“审查通过/无风险”结论。`
            )
        } else {
            lines.push(
                `- ⚠️ AI 审查部分未完成：${
                    report.partialErrors.length
                } 项错误（${categories.join(', ') || 'unknown'}）；以下结论仅覆盖成功部分，不代表其余代码无风险。`
            )
        }
    }
    lines.push('', `> ${report.humanDecisionNotice}`)
    if (options.runKey) {
        lines.push('', `<!-- ai-review-key: ${options.runKey} -->`)
    }
    return lines.join('\n')
}

export function renderInlineComment(
    finding: ReviewFinding,
    options: {runKey?: string} = {}
): string {
    const lines: string[] = [
        `**[AI建议 · ${riskLabel(finding.riskLevel)}]** \`${finding.ruleId}\``,
        '',
        `**问题：** ${finding.summary}`,
        '',
        `**规范条款：** ${finding.specRef.document} ${finding.specRef.version} · ${finding.specRef.clause}`
    ]
    if (finding.evidence) {
        lines.push('', `**证据：** \`${finding.evidence.replace(/`/g, '\\`')}\``)
    }
    lines.push(
        '',
        `**原因：** ${finding.reason}`,
        `**修复建议：** ${finding.suggestion}`,
        `**置信度：** ${confidenceLabel(finding.confidence)} · **需人工确认：** ${
            finding.uncertainty ? finding.uncertainty : '无'
        }`,
        '',
        '> 本评论为 AI 建议，最终是否采纳与合并由人工评审人决定。',
        '',
        `<!-- ai-review-key: ${options.runKey ?? finding.id} -->`
    )
    return lines.join('\n')
}

export function renderMarkdownReport(
    report: ReviewReport,
    options: RenderGlobalSummaryOptions = {}
): string {
    const parts: string[] = [
        renderGlobalSummary(report, {
            runKey: options.runKey,
            reviewedFileCount: options.reviewedFileCount ?? report.reviewedFileCount
        })
    ]
    if (report.findings.length > 0) {
        parts.push('', '## 发现详情（AI 建议）')
        for (const finding of report.findings) {
            parts.push(
                '',
                `### ${finding.file}:${finding.line} \`${finding.ruleId}\``,
                '',
                renderInlineComment(finding)
            )
        }
    }
    if (report.status === 'skipped') {
        parts.push(
            '',
            '## 跳过说明',
            '',
            '本轮未命中可审查文件或未触发规则包，不调用模型进行审查。'
        )
    }
    return parts.join('\n')
}

export function renderJsonReport(report: ReviewReport): string {
    return JSON.stringify(report, null, 2)
}

export function serializeCommentKey(findingOrKey: ReviewFinding | string): string {
    if (typeof findingOrKey === 'string') {
        return findingOrKey
    }
    return findingOrKey.id
}
