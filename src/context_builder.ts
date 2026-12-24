import {normalizeRepoPath} from './ignore'
import type {RepoFileProvider} from './repo_provider'
import type {
    ContextModeUsed,
    ContextSummary,
    KnowledgeDocument,
    ReviewConfig,
    ToolTraceEntry
} from './types'

export interface RepoOverview {
    rootPath: string
    treeSummary: string
    fileCount: number
    topLevel: string[]
    truncated: boolean
}

export interface RepoOverviewOptions {
    maxDepth?: number
    maxEntries?: number
    maxFiles?: number
}

export function truncateBytes(text: string, maxBytes: number): string {
    if (!text) {
        return ''
    }
    const buffer = Buffer.from(text, 'utf8')
    if (buffer.length <= maxBytes) {
        return text
    }
    return `${buffer.slice(0, Math.max(0, maxBytes)).toString('utf8')}\n...[已截断]`
}

export async function buildRepoOverview(
    provider: RepoFileProvider,
    options: RepoOverviewOptions = {}
): Promise<RepoOverview> {
    const maxDepth = options.maxDepth ?? 3
    const maxEntries = options.maxEntries ?? 200
    const maxFiles = options.maxFiles ?? 5000
    const files = await provider.listFiles({maxResults: maxFiles})
    const normalized = files.map(file => normalizeRepoPath(file)).filter(Boolean)
    const topLevelSet = new Set<string>()
    for (const file of normalized) {
        const first = file.split('/')[0]
        if (first) {
            if (file.includes('/')) {
                topLevelSet.add(`${first}/`)
            } else {
                topLevelSet.add(first)
            }
        }
    }
    const topLevel = Array.from(topLevelSet).sort()
    const treeLines: string[] = []
    let truncated = false
    const shown = normalized.slice(0, maxEntries)
    if (normalized.length > shown.length) {
        truncated = true
    }
    for (const file of shown) {
        const segments = file.split('/')
        if (segments.length > maxDepth + 1) {
            truncated = true
            continue
        }
        const indent = '  '.repeat(Math.max(0, segments.length - 2))
        treeLines.push(`${indent}- ${segments[segments.length - 1]}`)
    }
    const treeSummary =
        treeLines.length > 0
            ? [
                  `顶层：${topLevel.slice(0, 40).join(', ')}`,
                  ...treeLines.slice(0, maxEntries)
              ].join('\n')
            : '（仓库文件列表为空或不可用）'
    return {
        rootPath: provider.rootPath ?? '',
        treeSummary,
        fileCount: normalized.length,
        topLevel,
        truncated
    }
}

export function renderRepoOverview(overview: RepoOverview): string {
    const lines = [
        `- 仓库根：\`${overview.rootPath || '远端/不可用'}\``,
        `- 文件数量（估算）：${overview.fileCount}`,
        `- 顶层目录/文件：${overview.topLevel.slice(0, 40).join(', ') || '无'}`,
        `- 是否截断：${overview.truncated ? '是' : '否'}`,
        '',
        '目录树摘要：'
    ]
    lines.push('```text')
    lines.push(overview.treeSummary)
    lines.push('```')
    return lines.join('\n')
}

export function renderConfigSummary(
    config: ReviewConfig,
    configRefs: Array<{path: string; sha256: string}> = []
): string {
    const lines = [
        `- 启用规则包：${config.enabledPacks.join(', ')}`,
        `- 忽略规则数量：${config.ignorePaths.length}`,
        `- 配置路径：\`${config.configPath}\``
    ]
    for (const ref of configRefs) {
        lines.push(`- 已加载仓库配置：\`${ref.path}\` (sha256: ${ref.sha256})`)
    }
    if (config.packInstructions) {
        const packIds = Object.keys(config.packInstructions)
        if (packIds.length > 0) {
            lines.push(`- 整包提示词定制：${packIds.join(', ')}`)
        }
    }
    if (config.pathInstructions && config.pathInstructions.length > 0) {
        lines.push(
            `- 路径级提示词定制：${config.pathInstructions
                .map(item => item.path)
                .join(', ')}`
        )
    }
    return lines.join('\n')
}

export interface FileContextInput {
    filePath: string
    diffText: string
    fileContent?: string | null
    overview?: RepoOverview
    knowledgeDocuments?: KnowledgeDocument[]
    config?: ReviewConfig
    configRefs?: Array<{path: string; sha256: string}>
}

export function buildFileContextText(input: FileContextInput): string {
    const sections: string[] = []
    sections.push(`## 待审文件\n\n- 路径：\`${input.filePath}\``)
    if (input.config) {
        sections.push(
            `## 仓库配置摘要\n\n${renderConfigSummary(
                input.config,
                input.configRefs ?? []
            )}`
        )
    }
    if (input.overview) {
        sections.push(`## 仓库结构概览\n\n${renderRepoOverview(input.overview)}`)
    }
    sections.push(
        `## 待审查 diff\n\n\`\`\`diff\n${truncateBytes(
            input.diffText,
            input.config?.maxDiffBytesPerFile ?? 200000
        )}\n\`\`\``
    )
    sections.push(
        `## 变更文件全文（仅用于理解上下文）\n\n\`\`\`text\n${truncateBytes(
            input.fileContent ?? '',
            input.config?.maxDiffBytesPerFile ?? 200000
        )}\n\`\`\``
    )
    return sections.join('\n\n')
}

export function createContextSummary(params: {
    contextModeUsed: ContextModeUsed
    toolTrace: ToolTraceEntry[]
    budgetExhausted?: boolean
}): ContextSummary {
    const toolCalls = params.toolTrace.length
    const readBytes = params.toolTrace.reduce((sum, entry) => {
        if (entry.tool === 'read' || entry.tool === 'load_rules') {
            return sum + entry.bytes
        }
        return sum
    }, 0)
    const truncated = params.toolTrace.some(
        entry => entry.status === 'truncated' || entry.status === 'budget_exhausted'
    )
    const budgetExhausted =
        params.budgetExhausted === true ||
        params.toolTrace.some(entry => entry.status === 'budget_exhausted')
    return {
        contextModeUsed: params.contextModeUsed,
        toolCalls,
        readBytes,
        truncated,
        budgetExhausted
    }
}

export function summarizeToolTrace(toolTrace: ToolTraceEntry[]): string {
    if (!toolTrace || toolTrace.length === 0) {
        return '无工具调用'
    }
    const byTool = new Map<string, number>()
    let bytes = 0
    let denied = 0
    let budget = 0
    for (const entry of toolTrace) {
        byTool.set(entry.tool, (byTool.get(entry.tool) ?? 0) + 1)
        bytes += entry.bytes
        if (entry.status === 'denied') {
            denied++
        }
        if (entry.status === 'budget_exhausted') {
            budget++
        }
    }
    const parts = Array.from(byTool.entries()).map(
        ([tool, count]) => `${tool}×${count}`
    )
    return `${parts.join(', ')}；累计 ${bytes} 字节；拒绝 ${denied} 次；预算耗尽 ${budget} 次`
}

export function determineContextModeUsed(params: {
    configuredMode: 'auto' | 'single_shot'
    sawAgentTools: boolean
    sawFallbackNoTools: boolean
}): ContextModeUsed {
    if (params.configuredMode === 'single_shot') {
        return 'single_shot'
    }
    if (params.sawFallbackNoTools && !params.sawAgentTools) {
        return 'fallback_no_tools'
    }
    if (params.sawAgentTools) {
        return 'agent_tools'
    }
    return 'single_shot'
}
