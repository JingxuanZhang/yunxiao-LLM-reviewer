import pLimit from 'p-limit'
import CodeSource from './code_source'
import {
    CodeReviewPatch,
    CodeReviewPatches,
    CompareResult,
    parsePatchDiffsToChangedFiles
} from './code_review_patch'
import CodeupClient, {CodeupCommentItem} from './codeup_client'
import {
    createDefaultReviewConfig,
    describeConfigSnapshot,
    resolveReviewConfig,
    DEFAULT_CONFIG_PATH
} from './config'
import {
    buildRepoOverview,
    determineContextModeUsed,
    renderRepoOverview
} from './context_builder'
import {createIgnoreMatcher, normalizeRepoPath} from './ignore'
import {loadKnowledge} from './knowledge'
import {LlmChat} from './llm_chat'
import {IParams} from './params'
import {composePrompt} from './prompt_compose'
import {computeConfiguredPromptHash} from './prompt_override'
import {
    determineReviewTargets,
    getEnabledPacks,
    getFileDiffText,
    loadEmbeddedPacks,
    routeRulesForFile
} from './prompt_pack'
import {
    buildReport,
    computeRunKey,
    countByRisk,
    dedupeFindings,
    normalizeFindings,
    renderGlobalSummary,
    renderInlineComment
} from './report'
import {
    createRepoProvider,
    RepoFileProvider
} from './repo_provider'
import {getRepoToolDefinitions, RepoTools} from './repo_tools'
import type {
    ChangedFile,
    ConfigRef,
    ContextModeUsed,
    FindingOrigin,
    KnowledgeRef,
    MrInfo,
    PackVersionRef,
    PartialError,
    ReviewConfig,
    ReviewError,
    ReviewFinding,
    ReviewReport,
    ReviewRun,
    RuleDisclosureReport,
    RulePack,
    Severity,
    SkippedFileSummary,
    ToolTraceEntry
} from './types'
import {
    classifyError,
    isStepError,
    StepError,
    toReviewError
} from './util/errors'
import {safeError, safeInfo, safeWarn} from './util/logger'

export interface ReviewCoreInput {
    params: IParams
    mr: MrInfo
    triggerType: 'merge_request' | 'other'
    changedFiles: ChangedFile[]
    provider: RepoFileProvider
    configText?: string | null
    packs?: RulePack[]
    llmChat: LlmChat
    runIdPrefix?: string
    now?: () => Date
}

export interface ReviewCoreResult {
    run: ReviewRun
    report: ReviewReport
    config: ReviewConfig
    skippedFiles: SkippedFileSummary[]
    reviewedFileCount: number
    warnings: string[]
    configRefs: ConfigRef[]
}

function createEmptyCounts(): Record<Severity, number> {
    return {high: 0, medium: 0, low: 0, info: 0}
}

function emptyDisclosure(): RuleDisclosureReport {
    return {
        selectedRuleIds: [],
        catalogRuleIds: [],
        loadedOnDemandRuleIds: [],
        truncated: false
    }
}

function buildMrUrl(mr: MrInfo): string {
    if (!mr.repoUrl) {
        return ''
    }
    return `${mr.repoUrl.replace(/\.git$/, '')}/change/${mr.mrLocalId}`
}

function createUnavailableCoreResult(
    input: {
        params: IParams
        mr: MrInfo
        triggerType: 'merge_request' | 'other'
        changedFiles: ChangedFile[]
        now?: () => Date
        runIdPrefix?: string
    },
    error: unknown,
    config?: ReviewConfig
): ReviewCoreResult {
    const stepError: StepError = isStepError(error)
        ? error
        : classifyError(error, 'config')
    const now = input.now ?? (() => new Date())
    const startedAt = now().toISOString()
    const effectiveConfig =
        config ?? createDefaultReviewConfig()
    if (input.params.infraFailureMode === 'fail_step') {
        effectiveConfig.infraFailureMode = 'fail_step'
    }
    const runId = `${input.runIdPrefix ?? 'local'}-${
        input.mr.mrLocalId || 0
    }-${Date.now()}`
    const reviewError: ReviewError = toReviewError(stepError)
    const run: ReviewRun = {
        runId,
        triggerType: input.triggerType,
        mr: input.mr,
        configSnapshot: describeConfigSnapshot(effectiveConfig),
        configRefs: [],
        packVersions: [],
        ruleDisclosure: emptyDisclosure(),
        knowledgeRefs: [],
        contextModeUsed: 'single_shot',
        toolTrace: [],
        changedFiles: input.changedFiles,
        status: 'unavailable',
        errors: [reviewError],
        findings: [],
        countsByRisk: createEmptyCounts(),
        startedAt,
        finishedAt: now().toISOString(),
        postedCommentKeys: []
    }
    const report = buildReport(run, {
        skippedFiles: [],
        reviewedFileCount: 0
    })
    return {
        run,
        report,
        config: effectiveConfig,
        skippedFiles: [],
        reviewedFileCount: 0,
        warnings: [],
        configRefs: []
    }
}

function packDisclosureForResult(
    packs: RulePack[],
    selected: Set<string>,
    catalog: Set<string>,
    loaded: Set<string>,
    truncated: boolean
): RuleDisclosureReport {
    return {
        selectedRuleIds: Array.from(selected),
        catalogRuleIds: Array.from(catalog).filter(id => !selected.has(id)),
        loadedOnDemandRuleIds: Array.from(loaded),
        truncated
    }
}

function computePackVersions(
    packs: RulePack[],
    config: ReviewConfig
): PackVersionRef[] {
    return packs.map(pack => ({
        id: pack.id,
        version: pack.version,
        specRef: pack.specRef,
        effectivePromptHash: computeConfiguredPromptHash(
            pack.promptBody ?? '',
            {
                packId: pack.id,
                packInstructions: config.packInstructions,
                pathInstructions: config.pathInstructions
            }
        )
    }))
}

function buildSkippedSummary(
    changedFiles: ChangedFile[],
    targets: ReturnType<typeof determineReviewTargets>
): SkippedFileSummary[] {
    const counts = new Map<string, number>()
    targets.forEach(target => {
        if (!target.willReview && target.skipReason) {
            counts.set(
                target.skipReason,
                (counts.get(target.skipReason) ?? 0) + 1
            )
        }
    })
    if (targets.length < changedFiles.length) {
        for (const file of changedFiles.slice(targets.length)) {
            if (file.ignored) {
                counts.set('ignored', (counts.get('ignored') ?? 0) + 1)
            }
        }
    }
    return Array.from(counts.entries()).map(([reason, count]) => ({
        reason,
        count
    }))
}

export async function runReviewOnChangedFiles(
    input: ReviewCoreInput
): Promise<ReviewCoreResult> {
    const now = input.now ?? (() => new Date())
    const startedAt = now().toISOString()
    const warnings: string[] = []
    const warn = (message: string): void => {
        warnings.push(message)
        safeWarn(message)
    }
    const runId = `${input.runIdPrefix ?? 'local'}-${
        input.mr.mrLocalId || 0
    }-${Date.now()}`

    let config: ReviewConfig = createDefaultReviewConfig()
    let configRefs: ConfigRef[] = []
    try {
        const allPacks = input.packs ?? loadEmbeddedPacks()
        const availablePackIds = allPacks.map(pack => pack.id)
        const resolved = resolveReviewConfig(input.params, {
            repoConfigText: input.configText,
            repoConfigPath: input.params.configPath,
            availablePackIds,
            warn
        })
        config = resolved.config
        if (resolved.configRef) {
            configRefs = [resolved.configRef]
        }
        const enabledPacks = getEnabledPacks(config.enabledPacks, allPacks)

        const ignoreMatcher = createIgnoreMatcher({
            stepPatterns: config.ignorePaths,
            warn
        })
        const changedFiles: ChangedFile[] = input.changedFiles.map(file => {
            const fileName = normalizeRepoPath(file.fileName)
            const match = ignoreMatcher.match(fileName)
            return {
                ...file,
                fileName,
                ignored: match.ignored,
                ignoreReason: match.ignored
                    ? match.reason ?? match.pattern
                    : undefined
            }
        })
        const contents = new Map<string, string>()
        for (const file of changedFiles) {
            contents.set(file.fileName, getFileDiffText(file))
        }
        const targets = determineReviewTargets(
            changedFiles,
            enabledPacks,
            config.pathInstructions,
            {contents}
        )
        targets.forEach((target, index) => {
            if (changedFiles[index]) {
                changedFiles[index].candidatePacks = [
                    ...target.candidatePacks
                ]
            }
        })
        const skippedFiles = buildSkippedSummary(changedFiles, targets)
        const packVersions = computePackVersions(enabledPacks, config)
        const contextModeUsedDefault: ContextModeUsed =
            config.contextMode === 'single_shot'
                ? 'single_shot'
                : 'single_shot'

        if (!targets.some(target => target.willReview)) {
            const allIgnored =
                changedFiles.length > 0 &&
                changedFiles.every(file => file.ignored)
            const skipReason = allIgnored ? 'all_ignored' : 'no_candidate'
            const run: ReviewRun = {
                runId,
                triggerType: input.triggerType,
                mr: input.mr,
                configSnapshot: describeConfigSnapshot(config),
                configRefs,
                packVersions,
                ruleDisclosure: emptyDisclosure(),
                knowledgeRefs: [],
                contextModeUsed: contextModeUsedDefault,
                toolTrace: [],
                changedFiles,
                status: 'skipped',
                skipReason,
                errors: [],
                findings: [],
                countsByRisk: createEmptyCounts(),
                startedAt,
                finishedAt: now().toISOString(),
                postedCommentKeys: []
            }
            const report = buildReport(run, {
                skippedFiles,
                reviewedFileCount: 0
            })
            return {
                run,
                report,
                config,
                skippedFiles,
                reviewedFileCount: 0,
                warnings,
                configRefs
            }
        }

        const targetFiles = targets
            .filter(target => target.willReview)
            .map(target => target.fileName)
        const knowledge = await loadKnowledge({
            provider: input.provider,
            discovery: config.knowledgeDiscovery,
            includeDirectoryKnowledge: config.includeDirectoryKnowledge,
            knowledgePaths: config.knowledgePaths,
            targetFiles,
            relevantTerms: targetFiles,
            maxDocBytes: config.maxKnowledgeDocBytes,
            maxTotalBytes: config.maxKnowledgeTotalBytes
        })
        const overview = await buildRepoOverview(input.provider)
        const overviewText =
            input.provider.kind === 'none'
                ? ''
                : renderRepoOverview(overview)

        const limit = pLimit(config.concurrency)
        const sharedToolTrace: ToolTraceEntry[] = []
        const selectedRuleIds = new Set<string>()
        const catalogRuleIds = new Set<string>()
        const loadedOnDemandRuleIds = new Set<string>()
        let disclosureTruncated = false
        let sawAgentTools = false
        let sawFallbackNoTools = false
        let successUnits = 0
        let unitCount = 0
        const errors: ReviewError[] = []
        const allFindings: ReviewFinding[] = []

        const units: Array<{targetIndex: number; pack: RulePack}> = []
        targets.forEach((target, targetIndex) => {
            if (!target.willReview) {
                return
            }
            for (const packId of target.candidatePacks) {
                const pack = enabledPacks.find(item => item.id === packId)
                if (pack) {
                    units.push({targetIndex, pack})
                }
            }
        })

        const tasks = units.map(unit =>
            limit(async () => {
                unitCount++
                const file = changedFiles[unit.targetIndex]
                const content = contents.get(file.fileName) ?? ''
                const routing = routeRulesForFile(
                    unit.pack,
                    file.fileName,
                    content
                )
                const fileContent = await input.provider.readFile(file.fileName)
                const composed = composePrompt({
                    pack: unit.pack,
                    routing,
                    filePath: file.fileName,
                    fileDiff: content,
                    fileContent,
                    config,
                    knowledgeDocuments: knowledge.documents,
                    repoOverviewText: overviewText,
                    packInstructions: config.packInstructions,
                    pathInstructions: config.pathInstructions,
                    legacyPrompt: config.llmChatPrompt
                })
                for (const id of composed.selectedRuleIds) {
                    selectedRuleIds.add(id)
                }
                for (const id of composed.catalogRuleIds) {
                    catalogRuleIds.add(id)
                }
                if (composed.truncated) {
                    disclosureTruncated = true
                }
                const repoTools = new RepoTools({
                    provider: input.provider,
                    config,
                    ignoreMatcher,
                    rulePack: unit.pack,
                    selectedRuleIds: composed.selectedRuleIds,
                    toolTrace: sharedToolTrace,
                    warn
                })
                const toolDefs =
                    config.contextMode === 'auto'
                        ? getRepoToolDefinitions({
                              enableLoadRulesTool:
                                  config.ruleDisclosure.enableLoadRulesTool,
                              allowRead: config.toolPolicy.allowRead,
                              allowGlob: config.toolPolicy.allowGlob,
                              allowGrep: config.toolPolicy.allowGrep,
                              allowList: config.toolPolicy.allowList
                          })
                        : []
                const llmResult = await input.llmChat.reviewFile({
                    systemPrompt: composed.systemPrompt,
                    userPrompt: composed.userPrompt,
                    filePath: file.fileName,
                    tools: toolDefs,
                    toolExecutor:
                        toolDefs.length > 0
                            ? async (name, args) => {
                                  const result = await repoTools.execute(
                                      name,
                                      args
                                  )
                                  return result.content
                              }
                            : undefined,
                    contextMode: config.contextMode,
                    selectedRuleIds: composed.selectedRuleIds,
                    catalogRuleIds: composed.catalogRuleIds
                })
                if (llmResult.contextModeUsed === 'agent_tools') {
                    sawAgentTools = true
                } else if (llmResult.contextModeUsed === 'fallback_no_tools') {
                    sawFallbackNoTools = true
                }
                for (const ruleId of repoTools.getContext()
                    .loadedOnDemandRuleIds) {
                    loadedOnDemandRuleIds.add(ruleId)
                    catalogRuleIds.delete(ruleId)
                }

                if (
                    llmResult.status === 'findings' ||
                    llmResult.status === 'no_findings'
                ) {
                    successUnits++
                    if (llmResult.status === 'findings') {
                        const normalized = normalizeFindings(
                            llmResult.findings,
                            {
                                pack: unit.pack,
                                filePath: file.fileName,
                                addedLineNumbers: file.addedLineNumbers,
                                includePreexisting: config.includePreexisting
                            }
                        )
                        allFindings.push(...normalized.findings)
                        for (const warning of normalized.warnings) {
                            warnings.push(warning)
                            safeWarn(warning)
                        }
                    }
                } else if (llmResult.status === 'parse_error') {
                    const stepError =
                        llmResult.error ??
                        classifyError('模型输出解析失败', 'llm')
                    errors.push(
                        toReviewError(stepError, 'llm', {
                            file: file.fileName
                        })
                    )
                    safeWarn(
                        `模型输出解析失败: ${file.fileName} (${stepError.message})`
                    )
                } else {
                    const stepError =
                        llmResult.error ??
                        classifyError('模型不可用', 'llm')
                    errors.push(
                        toReviewError(stepError, 'llm', {
                            file: file.fileName
                        })
                    )
                    safeWarn(
                        `模型审查不可用: ${file.fileName} (${stepError.category})`
                    )
                }
            })
        )
        await Promise.all(tasks)

        const findings = dedupeFindings(allFindings)
        const countsByRisk = countByRisk(findings)
        let status: ReviewRun['status']
        if (unitCount > 0 && successUnits === 0) {
            status = 'unavailable'
        } else if (errors.length > 0) {
            status = 'partial'
        } else if (findings.length > 0) {
            status = 'completed'
        } else {
            status = 'no_findings'
        }
        const contextModeUsed = determineContextModeUsed({
            configuredMode: config.contextMode,
            sawAgentTools,
            sawFallbackNoTools
        })
        const finalPackVersions = packsWithEffectiveHash(
            enabledPacks,
            config,
            packVersions
        )
        const run: ReviewRun = {
            runId,
            triggerType: input.triggerType,
            mr: input.mr,
            configSnapshot: describeConfigSnapshot(config),
            configRefs,
            packVersions: finalPackVersions,
            ruleDisclosure: packDisclosureForResult(
                enabledPacks,
                selectedRuleIds,
                catalogRuleIds,
                loadedOnDemandRuleIds,
                disclosureTruncated
            ),
            knowledgeRefs: knowledge.refs,
            contextModeUsed,
            toolTrace: sharedToolTrace,
            changedFiles,
            status,
            errors,
            findings,
            countsByRisk,
            startedAt,
            finishedAt: now().toISOString(),
            postedCommentKeys: []
        }
        const report = buildReport(run, {
            skippedFiles,
            reviewedFileCount: targetFiles.length
        })
        return {
            run,
            report,
            config,
            skippedFiles,
            reviewedFileCount: targetFiles.length,
            warnings,
            configRefs
        }
    } catch (error) {
        safeError(
            `审查流程配置/初始化失败: ${
                error instanceof Error ? error.message : String(error)
            }`
        )
        return createUnavailableCoreResult(
            {
                params: input.params,
                mr: input.mr,
                triggerType: input.triggerType,
                changedFiles: input.changedFiles,
                now: input.now,
                runIdPrefix: input.runIdPrefix
            },
            error,
            config
        )
    }
}

function packsWithEffectiveHash(
    packs: RulePack[],
    config: ReviewConfig,
    existing: PackVersionRef[]
): PackVersionRef[] {
    if (existing.length === packs.length) {
        return existing
    }
    return computePackVersions(packs, config)
}

export interface CodeReviewDeps {
    source?: CodeSource | null
    codeupClient?: CodeupClient
    llmChat?: LlmChat
    repoProvider?: RepoFileProvider
    packs?: RulePack[]
    now?: () => Date
    sleep?: (ms: number) => Promise<void>
}

export interface CodeReviewResult {
    run: ReviewRun
    report: ReviewReport
    config: ReviewConfig
    shouldFailStep: boolean
    postedCommentKeys: string[]
    skippedFiles: SkippedFileSummary[]
    reviewedFileCount: number
}

function stubMrInfo(params: IParams): MrInfo {
    return {
        orgId: params.orgId || '',
        repoId: 0,
        repoUrl: '',
        mrLocalId: 0,
        sourceBranch: '',
        targetBranch: '',
        fromCommitId: '',
        toCommitId: '',
        fromPatchSetId: '',
        toPatchSetId: ''
    }
}

function createSkippedNotMrResult(
    params: IParams,
    deps: CodeReviewDeps
): CodeReviewResult {
    const now = deps.now ?? (() => new Date())
    const config = createDefaultReviewConfig()
    config.infraFailureMode =
        params.infraFailureMode === 'fail_step'
            ? 'fail_step'
            : 'mark_unavailable'
    const startedAt = now().toISOString()
    const run: ReviewRun = {
        runId: `no-mr-${Date.now()}`,
        triggerType: 'other',
        mr: stubMrInfo(params),
        configSnapshot: describeConfigSnapshot(config),
        configRefs: [],
        packVersions: [],
        ruleDisclosure: emptyDisclosure(),
        knowledgeRefs: [],
        contextModeUsed: 'single_shot',
        toolTrace: [],
        changedFiles: [],
        status: 'skipped',
        skipReason: 'not_merge_request',
        errors: [],
        findings: [],
        countsByRisk: createEmptyCounts(),
        startedAt,
        finishedAt: now().toISOString(),
        postedCommentKeys: []
    }
    const report = buildReport(run, {
        skippedFiles: [],
        reviewedFileCount: 0
    })
    return {
        run,
        report,
        config,
        shouldFailStep: false,
        postedCommentKeys: [],
        skippedFiles: [],
        reviewedFileCount: 0
    }
}

function createCodeupUnavailableResult(
    params: IParams,
    mr: MrInfo,
    error: unknown,
    deps: CodeReviewDeps
): CodeReviewResult {
    const config = createDefaultReviewConfig()
    config.infraFailureMode =
        params.infraFailureMode === 'fail_step'
            ? 'fail_step'
            : 'mark_unavailable'
    config.yunxiaoToken = params.yunxiaoToken
    config.dashscopeApikey = params.dashscopeApikey
    const core = createUnavailableCoreResult(
        {
            params,
            mr,
            triggerType: 'merge_request',
            changedFiles: [],
            now: deps.now
        },
        error,
        config
    )
    const shouldFailStep =
        core.run.status === 'unavailable' &&
        config.infraFailureMode === 'fail_step'
    return {
        run: core.run,
        report: core.report,
        config,
        shouldFailStep,
        postedCommentKeys: [],
        skippedFiles: [],
        reviewedFileCount: 0
    }
}

export function extractCommentKeys(
    comments: Array<{content?: string} | CodeupCommentItem>
): Set<string> {
    const keys = new Set<string>()
    const regex = /<!--\s*ai-review-key:\s*([^>\s]+)\s*-->/g
    for (const comment of comments) {
        const content = comment?.content
        if (typeof content !== 'string') {
            continue
        }
        const decoded = content
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>')
            .replace(/&amp;/g, '&')
        let match: RegExpExecArray | null
        while ((match = regex.exec(decoded)) !== null) {
            keys.add(match[1])
        }
    }
    return keys
}

const codeReview = async (
    params: IParams,
    deps: CodeReviewDeps = {}
): Promise<CodeReviewResult> => {
    const source =
        deps.source !== undefined
            ? deps.source
            : params.getCurrentSourceWithMr()
    if (!source) {
        safeInfo(
            'Repository in current folder is not triggered by MergeRequest. Skip'
        )
        return createSkippedNotMrResult(params, deps)
    }
    safeInfo(
        `Repository in current folder is triggered by MergeRequest: ${source.data.codeupMrLocalId}`
    )

    const mrClient =
        deps.codeupClient ??
        new CodeupClient(params.yunxiaoToken, params.orgId, source, {
            sleep: deps.sleep
        })
    let mrInfo: MrInfo = {
        ...stubMrInfo(params),
        repoId: source.data.projectId,
        repoUrl: source.data.repo,
        mrLocalId: source.data.codeupMrLocalId
    }
    try {
        const patches = await mrClient.getDiffPatches()
        const patchList: CodeReviewPatch[] = Array.isArray(patches)
            ? patches
            : Array.isArray(patches?.patches)
              ? patches.patches
              : []
        const crPatches = new CodeReviewPatches(patchList)
        const compareResult: CompareResult = await mrClient.getDiff(
            crPatches.fromCommitId(),
            crPatches.toCommitId()
        )
        safeInfo(
            `Diff data between last two patches: ${compareResult.diffs.length} 个差异`
        )
        const mergeRequestDetail = await mrClient.getMergeRequest()
        if (mergeRequestDetail) {
            safeInfo(
                `Diff Request >>>>>> Merge Title: ${mergeRequestDetail.title}`
            )
        }
        mrInfo = {
            orgId: params.orgId || '',
            repoId: source.data.projectId,
            repoUrl: source.data.repo,
            mrLocalId: source.data.codeupMrLocalId,
            sourceBranch: mergeRequestDetail?.sourceBranch ?? '',
            targetBranch: mergeRequestDetail?.targetBranch ?? '',
            fromCommitId: crPatches.fromCommitId(),
            toCommitId: crPatches.toCommitId(),
            fromPatchSetId: crPatches.fromPatchSetId(),
            toPatchSetId: crPatches.toPatchSetId()
        }
        const changedFiles = parsePatchDiffsToChangedFiles(
            compareResult.diffs ?? []
        )
        const provider =
            deps.repoProvider ??
            createRepoProvider({
                params,
                codeupClient: mrClient,
                ref: mrInfo.sourceBranch
            })
        const configPath = (params.configPath || DEFAULT_CONFIG_PATH).trim()
        let configText: string | null = null
        try {
            configText = await provider.readFile(configPath)
        } catch {
            configText = null
        }
        const llmChat =
            deps.llmChat ??
            new LlmChat({
                apiKey: params.dashscopeApikey ?? '',
                modelName: params.modelName,
                baseUrl: params.aiBaseUrl,
                temperature: params.temperature,
                timeoutMs: params.llmTimeoutMs
            })
        const core = await runReviewOnChangedFiles({
            params,
            mr: mrInfo,
            triggerType: 'merge_request',
            changedFiles,
            provider,
            configText,
            packs: deps.packs,
            llmChat,
            now: deps.now
        })

        const run = core.run
        const config = core.config
        const postedCommentKeys: string[] = []
        const existingKeys = new Set<string>()
        if (config.dedupeComments) {
            try {
                const comments = await mrClient.listComments()
                for (const key of extractCommentKeys(comments)) {
                    existingKeys.add(key)
                }
            } catch (error) {
                safeWarn(
                    `评论列表接口不可用，去重降级为不去重: ${
                        error instanceof Error ? error.message : String(error)
                    }`
                )
            }
        }

        const postGlobal = async (
            content: string,
            key: string
        ): Promise<void> => {
            if (config.dedupeComments && existingKeys.has(key)) {
                return
            }
            try {
                await mrClient.postGlobalComment(
                    content,
                    mrInfo.fromPatchSetId,
                    mrInfo.toPatchSetId
                )
                postedCommentKeys.push(key)
                existingKeys.add(key)
            } catch (error) {
                const reviewError = toReviewError(error, 'codeup')
                run.errors.push(reviewError)
                safeError(
                    `全局摘要评论发布失败(${reviewError.category}): ${reviewError.message}`
                )
            }
        }

        if (run.status === 'skipped') {
            if (config.notifyOnSkip) {
                const runKey = computeRunKey({
                    mrLocalId: mrInfo.mrLocalId,
                    toCommitId: mrInfo.toCommitId,
                    packVersions: run.packVersions,
                    findings: []
                })
                await postGlobal(
                    renderGlobalSummary(core.report, {
                        runKey,
                        reviewedFileCount: core.reviewedFileCount
                    }),
                    runKey
                )
            }
        } else if (run.status === 'unavailable') {
            const runKey = computeRunKey({
                mrLocalId: mrInfo.mrLocalId,
                toCommitId: mrInfo.toCommitId,
                packVersions: run.packVersions,
                findings: []
            })
            await postGlobal(
                renderGlobalSummary(core.report, {
                    runKey,
                    reviewedFileCount: core.reviewedFileCount
                }),
                runKey
            )
        } else {
            for (const finding of run.findings) {
                if (config.dedupeComments && existingKeys.has(finding.id)) {
                    continue
                }
                try {
                    await mrClient.postInlineComment(
                        renderInlineComment(finding),
                        finding.file,
                        finding.line,
                        mrInfo.fromPatchSetId,
                        mrInfo.toPatchSetId
                    )
                    postedCommentKeys.push(finding.id)
                    existingKeys.add(finding.id)
                } catch (error) {
                    const reviewError = toReviewError(error, 'codeup', {
                        file: finding.file
                    })
                    run.errors.push(reviewError)
                    safeError(
                        `行内评论发布失败 ${finding.file}:${
                            finding.line
                        } (${reviewError.category}): ${reviewError.message}`
                    )
                }
            }
            const shouldPostSummary =
                run.findings.length > 0 ||
                config.postSummaryWhenNoFindings ||
                run.status === 'partial'
            if (shouldPostSummary) {
                const runKey = computeRunKey({
                    mrLocalId: mrInfo.mrLocalId,
                    toCommitId: mrInfo.toCommitId,
                    packVersions: run.packVersions,
                    findings: run.findings
                })
                await postGlobal(
                    renderGlobalSummary(core.report, {
                        runKey,
                        reviewedFileCount: core.reviewedFileCount
                    }),
                    runKey
                )
            }
        }

        run.postedCommentKeys = postedCommentKeys
        if (
            (run.status === 'completed' || run.status === 'no_findings') &&
            run.errors.length > 0
        ) {
            run.status = 'partial'
        }
        run.finishedAt = (deps.now ?? (() => new Date()))().toISOString()
        const finalReport = buildReport(run, {
            skippedFiles: core.skippedFiles,
            reviewedFileCount: core.reviewedFileCount
        })
        const shouldFailStep =
            run.status === 'unavailable' &&
            config.infraFailureMode === 'fail_step'
        return {
            run,
            report: finalReport,
            config,
            shouldFailStep,
            postedCommentKeys,
            skippedFiles: core.skippedFiles,
            reviewedFileCount: core.reviewedFileCount
        }
    } catch (error) {
        const stepError = isStepError(error)
            ? error
            : classifyError(error, 'codeup')
        safeError(`代码审查失败(${stepError.category}): ${stepError.message}`)
        return createCodeupUnavailableResult(params, mrInfo, stepError, deps)
    }
}

export default codeReview
