import axios, {AxiosResponse} from 'axios'
import * as step from '@flow-step/step-toolkit'
import {ReviewResult} from './llm_chat'
import CodeSource from './code_source'
import {CompareResult} from './code_review_patch'
import {
    classifyError,
    codeupApiError,
    codeupPermissionError,
    isStepError
} from './util/errors'
import {redactText, safeWarn} from './util/logger'

/**
 * Merge Request 响应类定义
 * 对应阿里云 Yunxiao API 的 GetChangeRequest 查询合并请求接口
 * 文档地址: https://help.aliyun.com/zh/yunxiao/developer-reference/getchangerequest-query-merge-request
 */
export interface MergeRequestResponse {
    /**
     * 当前分支领先目标分支的提交数（即 ahead 的提交数量）
     */
    ahead: number;

    /**
     * 所有合并要求是否都通过，true 表示可以合并，false 表示不能合并
     */
    allRequirementsPass: boolean;

    /**
     * MR 创建者信息
     */
    author: AuthorInfo;

    /**
     * 当前分支落后目标分支的提交数（即 behind 的提交数量）
     */
    behind: number;

    /**
     * 业务 ID，唯一标识一个 MR 的业务编号
     */
    bizId: string;

    /**
     * 是否可以执行 revert 或 cherry pick 操作
     */
    canRevertOrCherryPick: boolean;

    /**
     * 变更大小的分类（S、M、L 等）
     */
    changeSizeBucket: string;

    /**
     * 合并检查项列表
     */
    checkList: CheckListItem[];

    /**
     * MR 的创建来源，例如 WEB、API 等
     */
    createFrom: string;

    /**
     * MR 创建时间（ISO8601 格式）
     */
    createTime: string;

    /**
     * MR 的详细页面 URL
     */
    detailUrl: string;

    /**
     * 是否已经被 revert
     */
    hasReverted: boolean;

    /**
     * 本地 ID，表示 MR 在项目中的唯一编号
     */
    localId: number;

    /**
     * MR 类型，如 CODE_REVIEW、BUG_FIX 等
     */
    mrType: string;

    /**
     * 项目 ID
     */
    projectId: number;

    /**
     * MR 的评审人列表
     */
    reviewers: ReviewerInfo[];

    /**
     * 源分支名称
     */
    sourceBranch: string;

    /**
     * 源项目 ID
     */
    sourceProjectId: number;

    /**
     * MR 当前状态，如 UNDER_REVIEW, MERGED 等
     */
    status: string;

    /**
     * 订阅者列表（当前未使用）
     */
    subscribers: any[];

    /**
     * 是否支持 fast-forward 合并方式
     */
    supportMergeFastForwardOnly: boolean;

    /**
     * 目标分支名称
     */
    targetBranch: string;

    /**
     * 目标项目 ID
     */
    targetProjectId: number;

    /**
     * 目标项目的命名空间 + 名称
     */
    targetProjectNameWithNamespace: string;

    /**
     * 目标项目的命名空间 + 路径
     */
    targetProjectPathWithNamespace: string;

    /**
     * MR 标题
     */
    title: string;

    /**
     * 总评论数
     */
    totalCommentCount: number;

    /**
     * 未解决的评论数
     */
    unResolvedCommentCount: number;

    /**
     * MR 最后更新时间（ISO8601 格式）
     */
    updateTime: string;

    /**
     * 项目主页 URL
     */
    webUrl: string;
}

/**
 * MR 创建者信息
 */
export interface AuthorInfo {
    avatar: string;        // 头像链接
    email: string;         // 邮箱
    id: number;            // 用户 ID
    name: string;          // 用户姓名
    state: string;         // 用户状态（active/inactive）
    userId: string;        // 用户唯一标识
    username: string;      // 登录用户名
}

/**
 * MR 审核人信息
 */
export interface ReviewerInfo {
    avatar: string;        // 头像链接
    email: string;         // 邮箱
    hasCommented: boolean; // 是否已评论
    hasReviewed: boolean;  // 是否已审核
    id: number;            // 用户 ID
    name: string;          // 用户姓名
    reviewTime: null | string; // 审核时间（可能为空）
    state: string;         // 用户状态（active/inactive）
    userId: string;        // 用户唯一标识
    username: string;      // 登录用户名
}

/**
 * MR 合并检查项
 */
export interface CheckListItem {
    needAttentionItems: any[]; // 需要关注的检查项（当前为空）
    requirementRuleItems: RequirementRuleItem[]; // 合并规则检查项
}

/**
 * MR 合并规则检查项
 */
export interface RequirementRuleItem {
    itemType: string;     // 检查类型，如 MERGE_CONFLICT_CHECK、REVIEWER_APPROVED_CHECK、CI_CHECK
    pass: boolean;        // 是否通过检查
}


export interface CodeupCommentItem {
    id?: number | string
    comment_type?: string
    content?: string
    file_path?: string
    line_number?: number
    draft?: boolean
    resolved?: boolean
    [key: string]: unknown
}

export interface CreateCommentRequest {
    commentType: 'INLINE_COMMENT' | 'GLOBAL_COMMENT'
    content: string
    filePath?: string
    lineNumber?: number
    fromPatchSetId: string
    toPatchSetId: string
    draft?: boolean
    resolved?: boolean
}

export interface CodeupClientOptions {
    retryBaseDelayMs?: number
    maxRetries?: number
    requestTimeoutMs?: number
    sleep?: (ms: number) => Promise<void>
}

function defaultSleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms))
}

function escapeHtmlContent(content: string): string {
    const markerRegex = /<!--\s*ai-review-key:\s*([^>]+?)\s*-->/g
    const markers: string[] = []
    const masked = content.replace(markerRegex, match => {
        const token = `__AI_REVIEW_KEY_${markers.length}__`
        markers.push(match)
        return token
    })
    let escaped = masked
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;')
    markers.forEach((marker, index) => {
        escaped = escaped.split(`__AI_REVIEW_KEY_${index}__`).join(marker)
    })
    return escaped
}

function shouldRetryCodeupError(error: unknown): boolean {
    if (isStepError(error)) {
        return error.retriable
    }
    const shape = error as {
        status?: number
        code?: string
        response?: {status?: number}
        message?: string
    }
    const status = shape?.status ?? shape?.response?.status
    if (status === 429 || (typeof status === 'number' && status >= 500)) {
        return true
    }
    const code = String(shape?.code ?? '').toLowerCase()
    const message = String(shape?.message ?? '').toLowerCase()
    return (
        code.includes('econnreset') ||
        code.includes('econnrefused') ||
        code.includes('etimedout') ||
        code.includes('econnaborted') ||
        message.includes('timeout') ||
        message.includes('temporarily unavailable')
    )
}

class CodeupClient {
    private baseUrl: string
    private token: string
    private orgId: string
    private repoUrl: string
    private repoId: number
    private mrLocalId: number
    private readonly maxRetries: number
    private readonly retryBaseDelayMs: number
    private readonly requestTimeoutMs: number
    private readonly sleep: (ms: number) => Promise<void>

    constructor(
        token: string,
        orgId: string,
        source: CodeSource,
        options: CodeupClientOptions = {}
    ) {
        this.baseUrl = 'https://openapi-rdc.aliyuncs.com/oapi/v1/codeup'
        this.token = token
        this.orgId = orgId
        this.repoUrl = source.data.repo
        this.repoId = source?.data?.projectId
        this.mrLocalId = source?.data?.codeupMrLocalId
        this.maxRetries = options.maxRetries ?? 3
        this.retryBaseDelayMs = options.retryBaseDelayMs ?? 500
        this.requestTimeoutMs = options.requestTimeoutMs ?? 120000
        this.sleep = options.sleep ?? defaultSleep
    }

    private headers(): Record<string, string> {
        return {
            'Content-Type': 'application/json',
            'x-yunxiao-token': this.token
        }
    }

    private async requestWithRetry<T>(
        context: string,
        fn: () => Promise<T>
    ): Promise<T> {
        let lastError: unknown
        for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
            try {
                return await fn()
            } catch (error) {
                lastError = error
                if (attempt >= this.maxRetries || !shouldRetryCodeupError(error)) {
                    break
                }
                const delay = this.retryBaseDelayMs * Math.pow(2, attempt)
                safeWarn(
                    `[codeup] ${context} 请求失败，第 ${attempt + 1} 次重试，等待 ${delay}ms (${redactText(
                        error instanceof Error ? error.message : String(error)
                    )})`
                )
                await this.sleep(delay)
            }
        }
        const classified = classifyError(lastError, 'codeup')
        if (classified.category === 'codeup_permission') {
            throw codeupPermissionError(classified.message, {
                statusCode: classified.statusCode,
                cause: lastError
            })
        }
        throw codeupApiError(classified.message, {
            retriable: classified.retriable,
            statusCode: classified.statusCode,
            cause: lastError
        })
    }

    private logRequestFailure(context: string, error: unknown): void {
        safeWarn(
            `[codeup] ${context} 失败: ${redactText(
                error instanceof Error ? error.message : String(error)
            )}`
        )
    }

    /**
     * 获取指定仓库中某个文件的内容
     *
     * @param filePath 文件在仓库中的路径
     * @param ref 指定的ref，可以是分支名或提交ID
     * @returns 返回一个Promise，解析为文件内容
     */
    public async getFileContent(
        filePath: string,
        ref: string
    ): Promise<string | null> {
        const url = `${this.baseUrl}/organizations/${this.orgId}/repositories/${this.repoId}/files/${encodeURIComponent(filePath)}?ref=${encodeURIComponent(ref)}`
        try {
            const response: AxiosResponse = await this.requestWithRetry(
                `getFileContent ${filePath}`,
                () =>
                    axios.get(url, {
                        headers: this.headers(),
                        timeout: this.requestTimeoutMs
                    })
            )
            const data = response.data
            if (!data || typeof data !== 'object') {
                return ''
            }
            if (data.content === undefined || data.content === null) {
                return ''
            }
            if (!data.encoding || data.encoding === 'text') {
                return String(data.content)
            }
            return Buffer.from(String(data.content), 'base64').toString('utf-8')
        } catch (error) {
            const shape = error as {
                category?: string
                statusCode?: number
                status?: number
            }
            if (shape?.statusCode === 404 || shape?.status === 404) {
                return null
            }
            this.logRequestFailure(`getFileContent ${filePath}`, error)
            return null
        }
    }

    public async getFileBlob(filePath: string, ref: string): Promise<string> {
        const content = await this.getFileContent(filePath, ref)
        return content ?? ''
    }


    /**
     * 获取当前合并请求的详细信息
     *
     * @returns 返回一个Promise，解析为合并请求的详细信息对象
     */
    public async getMergeRequest(): Promise<MergeRequestResponse> {
        // 构造请求URL
        const url = `${this.baseUrl}/organizations/${this.orgId}/repositories/${this.repoId}/changeRequests/${this.mrLocalId}`
        try {
            const response: AxiosResponse = await this.requestWithRetry(
                'getMergeRequest',
                () =>
                    axios.get(url, {
                        headers: this.headers(),
                        timeout: this.requestTimeoutMs
                    })
            )
            return response.data
        } catch (error) {
            this.logRequestFailure('getMergeRequest', error)
            throw error
        }
    }


    /**
     * 异步获取差异补丁信息
     *
     * 本函数通过发送HTTP GET请求，获取指定组织、仓库和变更请求的差异补丁信息
     * 使用Axios库进行网络请求，并处理响应结果或潜在错误
     *
     * @returns {Promise<any>} 返回一个Promise对象，解析为API响应的数据
     * @throws {Error} 当网络请求失败或处理错误时，抛出错误
     */
    public async getDiffPatches(): Promise<any> {
        const url = `${this.baseUrl}/organizations/${this.orgId}/repositories/${this.repoId}/changeRequests/${this.mrLocalId}/diffs/patches`
        try {
            const response: AxiosResponse = await this.requestWithRetry(
                'getDiffPatches',
                () =>
                    axios.get(url, {
                        headers: this.headers(),
                        timeout: this.requestTimeoutMs
                    })
            )
            const data = response.data
            if (data && Array.isArray(data.patches)) {
                return data.patches
            }
            return data
        } catch (error) {
            this.logRequestFailure('getDiffPatches', error)
            throw error
        }
    }

    /**
     * 异步获取两个提交之间的差异信息
     *
     * 本函数通过调用API来获取指定的两个提交（fromCommitId和toCommitId）之间的差异信息，包括提交者姓名和差异内容
     * 主要用于比较代码库中两个提交版本的差异
     *
     * @param fromCommitId 起始提交的ID，用于比较的起点
     * @param toCommitId 结束提交的ID，用于比较的终点
     * @returns Promise 返回一个Promise，解析为CompareResult对象，包含提交者姓名和差异内容
     * @throws 当API请求失败或解析响应出错时，抛出错误
     */
    public async getDiff(fromCommitId: string, toCommitId: string): Promise<CompareResult> {
        const url = `${this.baseUrl}/organizations/${this.orgId}/repositories/${this.repoId}/compares?from=${encodeURIComponent(fromCommitId)}&to=${encodeURIComponent(toCommitId)}`
        try {
            const response: AxiosResponse = await this.requestWithRetry(
                'getDiff',
                () =>
                    axios.get(url, {
                        headers: this.headers(),
                        timeout: this.requestTimeoutMs
                    })
            )
            return new CompareResult(
                response.data?.committerName ?? '',
                response.data?.diffs ?? []
            )
        } catch (error) {
            this.logRequestFailure('getDiff', error)
            throw error
        }
    }

    /**
     * 在合并请求中发表评论
     *
     * 该函数负责将给定的评论内容发布到指定的合并请求中它会对评论内容进行HTML转义，以确保评论文本中的特殊字符不会被错误解析
     * 函数还会处理网络请求的错误，并将错误信息输出到控制台
     *
     * @param r 包含评论信息的对象，包括评论文本、文件名和行号等信息
     * @param fromPatchSetId 评论来源的补丁集ID
     * @param toPatchSetId 评论目标的补丁集ID
     */
    private async postComment(request: CreateCommentRequest): Promise<any> {
        const url = `${this.baseUrl}/organizations/${this.orgId}/repositories/${this.repoId}/changeRequests/${this.mrLocalId}/comments`
        const escaped = escapeHtmlContent(request.content)
        const payload: Record<string, unknown> = {
            comment_type: request.commentType,
            content: escaped
        }
        if (request.commentType === 'INLINE_COMMENT') {
            payload.file_path = request.filePath
            payload.line_number =
                typeof request.lineNumber === 'number' && request.lineNumber > 0
                    ? request.lineNumber
                    : null
            payload.resolved = request.resolved ?? false
        }
        payload.from_patchset_biz_id = request.fromPatchSetId
        payload.to_patchset_biz_id = request.toPatchSetId
        payload.patchset_biz_id = request.toPatchSetId
        payload.draft = request.draft ?? false
        try {
            const response = await this.requestWithRetry('postComment', () =>
                axios.post(url, payload, {
                    headers: this.headers(),
                    timeout: this.requestTimeoutMs
                })
            )
            const location =
                request.commentType === 'INLINE_COMMENT'
                    ? `${request.filePath}:${request.lineNumber}`
                    : 'GLOBAL_COMMENT'
            step.info(
                `Has Commented on ${location}: ${redactText(
                    escaped.slice(0, 200)
                )}`
            )
            return response.data
        } catch (error) {
            this.logRequestFailure(
                `postComment ${request.commentType} ${
                    request.filePath ?? ''
                }`,
                error
            )
            throw error
        }
    }

    async postInlineComment(
        content: string,
        filePath: string,
        lineNumber: number | undefined,
        fromPatchSetId: string,
        toPatchSetId: string
    ): Promise<any> {
        return this.postComment({
            commentType: 'INLINE_COMMENT',
            content,
            filePath,
            lineNumber,
            fromPatchSetId,
            toPatchSetId,
            draft: false,
            resolved: false
        })
    }

    async postGlobalComment(
        content: string,
        fromPatchSetId: string,
        toPatchSetId: string
    ): Promise<any> {
        return this.postComment({
            commentType: 'GLOBAL_COMMENT',
            content,
            fromPatchSetId,
            toPatchSetId,
            draft: false
        })
    }

    async commentOnMR(r: ReviewResult, fromPatchSetId: string, toPatchSetId: string) {
        const lineNumber = (r as ReviewResult & {lineNumber?: number}).lineNumber
        await this.postInlineComment(
            `【本评论来自大模型】\n${r.comment}`,
            r.fileName,
            lineNumber === -1 ? undefined : lineNumber,
            fromPatchSetId,
            toPatchSetId
        )
    }

    async listComments(): Promise<CodeupCommentItem[]> {
        const url = `${this.baseUrl}/organizations/${this.orgId}/repositories/${this.repoId}/changeRequests/${this.mrLocalId}/comments/list`
        const response: AxiosResponse = await this.requestWithRetry(
            'listComments',
            () =>
                axios.post(url, {}, {
                    headers: this.headers(),
                    timeout: this.requestTimeoutMs
                })
        )
        const data = response.data
        if (Array.isArray(data)) {
            return data as CodeupCommentItem[]
        }
        if (data && typeof data === 'object') {
            if (Array.isArray((data as any).result)) {
                return (data as any).result as CodeupCommentItem[]
            }
            if (Array.isArray((data as any).comments)) {
                return (data as any).comments as CodeupCommentItem[]
            }
            if (Array.isArray((data as any).data)) {
                return (data as any).data as CodeupCommentItem[]
            }
        }
        return []
    }

    async listRepositoryFiles(ref: string): Promise<string[]> {
        const endpoints = [
            `${this.baseUrl}/organizations/${this.orgId}/repositories/${this.repoId}/files?ref=${encodeURIComponent(ref)}`,
            `${this.baseUrl}/organizations/${this.orgId}/repositories/${this.repoId}/tree?ref=${encodeURIComponent(ref)}`
        ]
        for (const url of endpoints) {
            try {
                const response: AxiosResponse = await this.requestWithRetry(
                    'listRepositoryFiles',
                    () =>
                        axios.get(url, {
                            headers: this.headers(),
                            timeout: this.requestTimeoutMs
                        })
                )
                const data = response.data
                const items = Array.isArray(data)
                    ? data
                    : Array.isArray(data?.result)
                      ? data.result
                      : Array.isArray(data?.files)
                        ? data.files
                        : []
                const paths: string[] = []
                for (const item of items) {
                    if (typeof item === 'string') {
                        paths.push(item)
                    } else if (item && typeof item === 'object') {
                        const candidate =
                            (item as any).filePath ??
                            (item as any).path ??
                            (item as any).name
                        if (typeof candidate === 'string') {
                            paths.push(candidate)
                        }
                    }
                }
                if (paths.length > 0 || items.length === 0) {
                    return paths
                }
            } catch (error) {
                this.logRequestFailure('listRepositoryFiles', error)
            }
        }
        return []
    }

    getMRUrl() {
        return `${this.repoUrl.replace('.git', '')}/change/${this.mrLocalId}`
    }

}

export {CodeupClient}

export default CodeupClient
