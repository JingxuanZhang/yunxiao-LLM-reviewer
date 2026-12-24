import type {ErrorCategory} from './util/errors'

export type Severity = 'high' | 'medium' | 'low' | 'info'
export const SEVERITY_SCALE: Severity[] = ['high', 'medium', 'low', 'info']

export type OutputContract = 'review-finding/v1'
export type PromptStrategy = 'prepend' | 'append' | 'replace'
export type ReviewStatus =
    | 'completed'
    | 'no_findings'
    | 'skipped'
    | 'partial'
    | 'unavailable'
export type FindingOrigin = 'introduced' | 'pre_existing'
export type Confidence = 'high' | 'medium' | 'low'
export type ChangeType = 'added' | 'modified' | 'deleted' | 'renamed' | 'binary'
export type ContextMode = 'auto' | 'single_shot'
export type ContextModeUsed = 'agent_tools' | 'single_shot' | 'fallback_no_tools'
export type InfraFailureMode = 'mark_unavailable' | 'fail_step'
export type KnowledgeScope = 'root' | 'directory' | 'configured'
export type KnowledgeMode = 'full' | 'index_only' | 'excerpt' | 'skipped'
export type KnowledgeStatus = 'loaded' | 'missing' | 'too_large_skipped' | 'error'
export type RepoToolName = 'read' | 'glob' | 'grep' | 'list' | 'load_rules'
export type ToolTraceStatus =
    | 'ok'
    | 'denied'
    | 'truncated'
    | 'budget_exhausted'
    | 'error'

export interface SpecRef {
    document: string
    version: string
    sha256?: string
    clause?: string
}

export interface PackSpecRef extends SpecRef {
    sha256: string
}

export interface FindingSpecRef {
    document: string
    version: string
    clause: string
}

export interface RulePackTriggers {
    pathGlobs: string[]
    contentKeywords: string[]
}

export interface RulePackScope {
    includeGlobs?: string[]
    excludeGlobs?: string[]
    languages?: string[]
}

export interface PackRuleDisclosure {
    maxInlineRules?: number
}

export interface RuleTrigger {
    pathGlobs?: string[]
    contentKeywords?: string[]
    groups?: string[]
}

export interface RuleDefinition {
    ruleId: string
    specClause: string
    defaultRisk: Severity
    title: string
    ruleText: string
    why: string
    checks?: string[]
    antiPatterns?: string[]
    suggestions?: string[]
    triggers?: RuleTrigger
    promptGroup?: string
}

export interface RulePack {
    id: string
    version: string
    displayName: string
    description: string
    language?: string
    enabledByDefault?: boolean
    specRef: PackSpecRef
    severityScale: Severity[]
    outputContract: OutputContract
    triggers: RulePackTriggers
    scope?: RulePackScope
    ruleDisclosure?: PackRuleDisclosure
    promptTemplate: string
    rulesFile: string
    promptFile?: string
    promptBody?: string
    promptHash?: string
    rules?: RuleDefinition[]
    sourceDir?: string
}

export interface SpecClause {
    clauseId: string
    title: string
    mandatory: boolean
    section: string
}

export interface SpecIndex {
    document: string
    version: string
    sha256: string
    clauses: SpecClause[]
}

export interface SpecSyncReport {
    ok: boolean
    docHashMatches: boolean
    missingClauseCoverage: string[]
    unknownClauseRefs: string[]
    ruleRenderMismatches: string[]
    skillRefMismatches: string[]
    details: string[]
}

export interface PromptOverride {
    packId?: string
    strategy: PromptStrategy
    content: string
    source?: 'pack_instructions' | 'path_instructions'
    path?: string
}

export interface PathInstruction {
    path: string
    instructions: Record<string, PromptOverride>
}

export interface RuleDisclosureSettings {
    maxInlineRules: number
    enableLoadRulesTool: boolean
}

export interface KnowledgeDisclosureSettings {
    excerptMode: 'headings_plus_relevant' | string
}

export interface ToolBudget {
    maxCalls: number
    maxReadBytes: number
    maxGlobResults: number
    maxGrepResults: number
}

export interface ToolPolicy {
    allowRead: boolean
    allowGlob: boolean
    allowGrep: boolean
    allowList?: boolean
    denyPaths: string[]
    maxFileBytes: number
}

export interface ReviewConfig {
    configPath: string
    enabledPacks: string[]
    ignorePaths: string[]
    packInstructions: Record<string, PromptOverride>
    pathInstructions: PathInstruction[]
    knowledgePaths: string[]
    knowledgeDiscovery: boolean
    includeDirectoryKnowledge: boolean
    maxKnowledgeDocBytes: number
    maxKnowledgeTotalBytes: number
    ruleDisclosure: RuleDisclosureSettings
    knowledgeDisclosure: KnowledgeDisclosureSettings
    includePreexisting: boolean
    notifyOnSkip: boolean
    postSummaryWhenNoFindings: boolean
    dedupeComments: boolean
    concurrency: number
    maxDiffBytesPerFile: number
    llmTimeoutMs: number
    contextMode: ContextMode
    toolBudget: ToolBudget
    toolPolicy: ToolPolicy
    infraFailureMode: InfraFailureMode
    llmChatPrompt: string
    modelName: string
    aiBaseUrl: string
    temperature: number
    yunxiaoToken?: string
    orgId?: string
    dashscopeApikey?: string
}

export interface MrInfo {
    orgId: string
    repoId: number
    repoUrl: string
    mrLocalId: number
    sourceBranch: string
    targetBranch: string
    fromCommitId: string
    toCommitId: string
    fromPatchSetId: string
    toPatchSetId: string
}

export interface ReviewError {
    category: ErrorCategory
    message: string
    file?: string
    tool?: string
    retriable?: boolean
    statusCode?: number
}

export interface PackVersionRef {
    id: string
    version: string
    specRef: PackSpecRef
    effectivePromptHash: string
}

export interface ConfigRef {
    path: string
    sha256: string
    mergedOrder?: number
}

export interface RuleDisclosureReport {
    selectedRuleIds: string[]
    catalogRuleIds: string[]
    loadedOnDemandRuleIds: string[]
    truncated: boolean
}

export interface DiffHunk {
    fileName: string
    startLine: number
    diff: string
    addedLines: number[]
    truncated: boolean
}

export interface ChangedFile {
    fileName: string
    oldPath?: string
    changeType: ChangeType
    ignored: boolean
    ignoreReason?: string
    candidatePacks: string[]
    hunks: DiffHunk[]
    addedLineNumbers: number[]
    diffBytes: number
}

export interface KnowledgeDocument {
    path: string
    scope: KnowledgeScope
    content: string
    sha256: string
    originalBytes: number
    loadedBytes: number
    mode: KnowledgeMode
    loadedSections: string[]
    truncated: boolean
}

export interface KnowledgeRef {
    path: string
    sha256: string
    originalBytes: number
    loadedBytes: number
    truncated: boolean
    status: KnowledgeStatus
    mode?: KnowledgeMode
    loadedSections?: string[]
}

export type RepoTool = RepoToolName

export interface RepoToolCall {
    tool: RepoTool
    args: Record<string, unknown>
}

export interface ToolTraceEntry {
    tool: RepoTool
    argsSummary: Record<string, unknown>
    resultCount: number
    bytes: number
    durationMs: number
    status: ToolTraceStatus
    error?: string
}

export interface TargetMatch {
    packId: string
    reason: 'path' | 'keyword'
    pattern?: string
}

export interface ReviewTarget {
    fileName: string
    candidatePacks: string[]
    matchedBy: TargetMatch[]
    inScope: boolean
    willReview: boolean
    skipReason?:
        | 'ignored'
        | 'no_trigger'
        | 'out_of_scope'
        | 'deleted_or_binary'
        | 'too_large'
}

export interface ReviewFinding {
    id: string
    packId: string
    packVersion: string
    ruleId: string
    riskLevel: Severity
    aiAdvisory: true
    origin: FindingOrigin
    file: string
    line: number
    summary: string
    evidence?: string
    reason: string
    suggestion: string
    specRef: FindingSpecRef
    confidence?: Confidence
    uncertainty?: string
    humanDecision?: 'pending' | 'accepted' | 'rejected'
}

export interface ReviewRun {
    runId: string
    triggerType: 'merge_request' | 'other'
    mr: MrInfo
    configSnapshot: Record<string, unknown>
    configRefs: ConfigRef[]
    packVersions: PackVersionRef[]
    ruleDisclosure: RuleDisclosureReport
    knowledgeRefs: KnowledgeRef[]
    contextModeUsed: ContextModeUsed
    toolTrace: ToolTraceEntry[]
    changedFiles: ChangedFile[]
    status: ReviewStatus
    skipReason?: string
    errors: ReviewError[]
    findings: ReviewFinding[]
    countsByRisk: Record<Severity, number>
    startedAt: string
    finishedAt?: string
    postedCommentKeys: string[]
}

export interface ContextSummary {
    contextModeUsed: ContextModeUsed
    toolCalls: number
    readBytes: number
    truncated: boolean
    budgetExhausted: boolean
}

export interface SkippedFileSummary {
    reason: string
    count: number
}

export interface PartialError {
    file?: string
    category: ErrorCategory
    message?: string
}

export interface ReviewReport {
    runId: string
    status: ReviewStatus
    mrUrl: string
    packVersions: PackVersionRef[]
    configRefs: ConfigRef[]
    knowledgeRefs: KnowledgeRef[]
    ruleDisclosure: RuleDisclosureReport
    contextSummary: ContextSummary
    toolTrace?: ToolTraceEntry[]
    countsByRisk: Record<Severity, number>
    highestRisk?: Severity | null
    findings: ReviewFinding[]
    skippedFiles: SkippedFileSummary[]
    partialErrors: PartialError[]
    humanDecisionNotice: string
    generatedAt: string
    reviewedFileCount?: number
}
