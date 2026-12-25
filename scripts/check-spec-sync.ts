import * as fs from 'fs'
import * as path from 'path'
import * as yaml from 'yaml'
import {
    generatePacksTs,
    listPackDirectories,
    loadPackFromDir,
    LoadedPack,
    PackValidationError,
    REPO_ROOT,
    sha256,
    validateSpecIndex
} from './lib/rule-packs'

interface SpecClause {
    clauseId: string
    title: string
    mandatory: boolean
    section: string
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

interface SyncSpecConfig {
    id: string
    document: string
    version: string
    indexFile: string
    sha256From?: string
}

interface SyncPackConfig {
    id: string
    directory: string
    version: string
    specId: string
    manifestFile?: string
    sha256From?: string
}

interface SyncSkillConfig {
    id: string
    path: string
    specId: string
    specVersion?: string
    packId: string
    packVersion?: string
    sha256From?: string
}

interface SyncConfig {
    version?: number
    specs: SyncSpecConfig[]
    packs: SyncPackConfig[]
    skills: SyncSkillConfig[]
    generated?: {
        packsFile?: string
    }
    gates?: Record<string, boolean>
}

interface SpecState {
    config: SyncSpecConfig
    index: {
        document: string
        version: string
        sha256: string
        clauses: SpecClause[]
    }
    actualHash?: string
    clausesById: Map<string, SpecClause>
}

interface PackState {
    pack: LoadedPack
    syncConfig?: SyncPackConfig
    specId?: string
}

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0
}

function normalizeNewlines(content: string): string {
    return content.replace(/\r\n?/g, '\n')
}

function normalizeVersion(version: string): string {
    return version.trim().toLowerCase().replace(/^v/, '')
}

function versionsEqual(a: string, b: string): boolean {
    return normalizeVersion(a) === normalizeVersion(b)
}

function extractDocumentVersion(documentText: string): string | null {
    const near = documentText.match(
        /(?:版本(?:号)?|version)[\s\S]{0,40}?(v?\d+(?:\.\d+)+)/i
    )
    if (near) {
        return near[1]
    }
    const head = documentText.slice(0, 2000).match(/\b(v\d+(?:\.\d+)+)\b/i)
    return head ? head[1] : null
}

function parseSyncConfig(filePath: string): SyncConfig {
    const raw = yaml.parse(fs.readFileSync(filePath, 'utf8'))
    if (!isObject(raw)) {
        throw new Error('sync-config.yaml 根节点必须是对象')
    }
    const specs = raw.specs
    const packs = raw.packs
    const skills = raw.skills
    if (!Array.isArray(specs)) {
        throw new Error('sync-config.yaml 缺少 specs 数组')
    }
    if (!Array.isArray(packs)) {
        throw new Error('sync-config.yaml 缺少 packs 数组')
    }
    if (!Array.isArray(skills)) {
        throw new Error('sync-config.yaml 缺少 skills 数组')
    }
    for (const [index, spec] of specs.entries()) {
        if (!isObject(spec)) {
            throw new Error(`sync-config.yaml specs[${index}] 必须是对象`)
        }
        for (const field of ['id', 'document', 'version', 'indexFile']) {
            if (!isNonEmptyString(spec[field])) {
                throw new Error(
                    `sync-config.yaml specs[${index}].${field} 必须是非空字符串`
                )
            }
        }
    }
    for (const [index, pack] of packs.entries()) {
        if (!isObject(pack)) {
            throw new Error(`sync-config.yaml packs[${index}] 必须是对象`)
        }
        for (const field of ['id', 'directory', 'version', 'specId']) {
            if (!isNonEmptyString(pack[field])) {
                throw new Error(
                    `sync-config.yaml packs[${index}].${field} 必须是非空字符串`
                )
            }
        }
    }
    for (const [index, skill] of skills.entries()) {
        if (!isObject(skill)) {
            throw new Error(`sync-config.yaml skills[${index}] 必须是对象`)
        }
        for (const field of ['id', 'path', 'specId', 'packId']) {
            if (!isNonEmptyString(skill[field])) {
                throw new Error(
                    `sync-config.yaml skills[${index}].${field} 必须是非空字符串`
                )
            }
        }
    }
    return raw as unknown as SyncConfig
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function pushUnique(target: string[], value: string): void {
    if (!target.includes(value)) {
        target.push(value)
    }
}

export interface SpecSyncCheckOptions {
    root?: string
}

export function runSpecSyncCheck(
    options: SpecSyncCheckOptions = {}
): SpecSyncReport {
    const root = options.root ?? REPO_ROOT
    const report: SpecSyncReport = {
        ok: false,
        docHashMatches: true,
        missingClauseCoverage: [],
        unknownClauseRefs: [],
        ruleRenderMismatches: [],
        skillRefMismatches: [],
        details: []
    }
    let failures = 0
    const addDetail = (message: string): void => {
        pushUnique(report.details, message)
    }
    const fail = (message: string): void => {
        failures++
        addDetail(message)
    }
    const failDocHash = (message: string): void => {
        report.docHashMatches = false
        fail(message)
    }

    const syncConfigPath = path.join(
        root,
        'review-rules',
        'spec',
        'sync-config.yaml'
    )
    let config: SyncConfig
    try {
        if (!fs.existsSync(syncConfigPath)) {
            failDocHash(`缺少规范同步配置: review-rules/spec/sync-config.yaml`)
            report.ok = false
            return report
        }
        config = parseSyncConfig(syncConfigPath)
    } catch (error) {
        failDocHash(
            `规范同步配置解析失败: ${
                error instanceof Error ? error.message : String(error)
            }`
        )
        report.ok = false
        return report
    }

    const specStates = new Map<string, SpecState>()
    for (const specConfig of config.specs) {
        const indexAbs = path.resolve(root, specConfig.indexFile)
        if (!fs.existsSync(indexAbs)) {
            failDocHash(`规范索引不存在: ${specConfig.indexFile}`)
            continue
        }
        let rawIndex: unknown
        try {
            rawIndex = yaml.parse(fs.readFileSync(indexAbs, 'utf8'))
        } catch (error) {
            failDocHash(
                `规范索引 YAML 解析失败 ${specConfig.indexFile}: ${
                    error instanceof Error ? error.message : String(error)
                }`
            )
            continue
        }
        const indexIssues = validateSpecIndex(rawIndex)
        if (indexIssues.length > 0) {
            for (const issue of indexIssues) {
                failDocHash(`规范索引 ${specConfig.indexFile}: ${issue}`)
            }
            continue
        }
        const index = rawIndex as {
            document: string
            version: string
            sha256: string
            clauses: SpecClause[]
        }
        if (index.document !== specConfig.document) {
            failDocHash(
                `规范索引 document (${index.document}) 与 sync-config (${specConfig.document}) 不一致`
            )
        }
        if (!versionsEqual(index.version, specConfig.version)) {
            failDocHash(
                `规范索引 version (${index.version}) 与 sync-config (${specConfig.version}) 不一致`
            )
        }

        const docAbs = path.resolve(root, specConfig.document)
        let actualHash: string | undefined
        if (!fs.existsSync(docAbs)) {
            failDocHash(`规范文档不存在: ${specConfig.document}`)
        } else {
            const docBuffer = fs.readFileSync(docAbs)
            actualHash = sha256(docBuffer)
            if (actualHash !== index.sha256.toLowerCase()) {
                failDocHash(
                    `规范文档 SHA-256 与索引不一致: 实际 ${actualHash}，索引 ${index.sha256}`
                )
            }
            const docText = docBuffer.toString('utf8')
            const extracted = extractDocumentVersion(docText)
            if (extracted) {
                if (!versionsEqual(extracted, index.version)) {
                    failDocHash(
                        `规范文档版本 (${extracted}) 与索引 (${index.version}) 不一致`
                    )
                }
            } else if (
                !docText
                    .toLowerCase()
                    .includes(index.version.toLowerCase())
            ) {
                failDocHash(
                    `规范文档未包含可识别的版本信息 (期望 ${index.version})`
                )
            }
        }

        const clausesById = new Map<string, SpecClause>()
        for (const clause of index.clauses) {
            clausesById.set(clause.clauseId, clause)
        }
        specStates.set(specConfig.id, {
            config: specConfig,
            index,
            actualHash,
            clausesById
        })
    }

    const syncPackById = new Map<string, SyncPackConfig>()
    for (const packConfig of config.packs) {
        syncPackById.set(packConfig.id, packConfig)
    }
    const packsRoot = path.join(root, 'review-rules', 'packs')
    const packDirs = listPackDirectories(packsRoot)
    const loadedPacks: LoadedPack[] = []
    const packStates: PackState[] = []
    const loadedPackIds = new Set<string>()

    for (const packDir of packDirs) {
        let pack: LoadedPack
        try {
            pack = loadPackFromDir(packDir, {root})
        } catch (error) {
            if (error instanceof PackValidationError) {
                for (const issue of error.issues) {
                    pushUnique(report.ruleRenderMismatches, `${path.basename(packDir)}: ${issue}`)
                    fail(`规则包 ${path.basename(packDir)}: ${issue}`)
                }
            } else {
                const message = `加载规则包失败 ${path.basename(packDir)}: ${
                    error instanceof Error ? error.message : String(error)
                }`
                pushUnique(report.ruleRenderMismatches, message)
                fail(message)
            }
            continue
        }
        loadedPacks.push(pack)
        loadedPackIds.add(pack.manifest.id)
        const syncPack = syncPackById.get(pack.manifest.id)
        let specId = syncPack?.specId
        if (syncPack) {
            if (syncPack.version !== pack.manifest.version) {
                fail(
                    `规则包 ${pack.manifest.id} 版本不一致: manifest=${pack.manifest.version}，sync-config=${syncPack.version}`
                )
            }
        } else {
            for (const state of specStates.values()) {
                if (
                    state.index.document === pack.manifest.specRef.document &&
                    versionsEqual(
                        state.index.version,
                        pack.manifest.specRef.version
                    )
                ) {
                    specId = state.config.id
                    break
                }
            }
        }

        if (!pack.promptMatches) {
            const message = `${pack.manifest.id}: prompt.md 与 rules.yaml + prompt.template.md 渲染结果不一致`
            pushUnique(report.ruleRenderMismatches, message)
            fail(message)
        }

        if (specId !== undefined) {
            const specState = specStates.get(specId)
            if (!specState) {
                fail(
                    `规则包 ${pack.manifest.id} 引用了未配置的规范: ${specId}`
                )
            } else {
                const specRef = pack.manifest.specRef
                if (specRef.document !== specState.index.document) {
                    failDocHash(
                        `规则包 ${pack.manifest.id} specRef.document (${specRef.document}) 与规范索引 (${specState.index.document}) 不一致`
                    )
                }
                if (!versionsEqual(specRef.version, specState.index.version)) {
                    failDocHash(
                        `规则包 ${pack.manifest.id} specRef.version (${specRef.version}) 与规范索引 (${specState.index.version}) 不一致`
                    )
                }
                const expectedHash =
                    specState.actualHash ?? specState.index.sha256.toLowerCase()
                if (specRef.sha256.toLowerCase() !== expectedHash) {
                    failDocHash(
                        `规则包 ${pack.manifest.id} specRef.sha256 与规范文档不一致: 期望 ${expectedHash}，实际 ${specRef.sha256}`
                    )
                }
                for (const rule of pack.rules) {
                    if (!specState.clausesById.has(rule.specClause)) {
                        pushUnique(
                            report.unknownClauseRefs,
                            rule.specClause
                        )
                        fail(
                            `规则 ${rule.ruleId} 引用了不存在的 specClause: ${rule.specClause}`
                        )
                    }
                }
            }
        }
        packStates.push({pack, syncConfig: syncPack, specId})
    }

    for (const packConfig of config.packs) {
        if (!loadedPackIds.has(packConfig.id)) {
            fail(
                `sync-config 登记的规则包未找到: ${packConfig.id} (${packConfig.directory})`
            )
        }
    }

    const coveredBySpec = new Map<string, Set<string>>()
    for (const packState of packStates) {
        if (!packState.specId) {
            continue
        }
        if (!coveredBySpec.has(packState.specId)) {
            coveredBySpec.set(packState.specId, new Set<string>())
        }
        const covered = coveredBySpec.get(packState.specId)!
        for (const rule of packState.pack.rules) {
            covered.add(rule.specClause)
        }
    }
    for (const specState of specStates.values()) {
        const covered = coveredBySpec.get(specState.config.id) ?? new Set<string>()
        for (const clause of specState.index.clauses) {
            if (clause.mandatory && !covered.has(clause.clauseId)) {
                pushUnique(
                    report.missingClauseCoverage,
                    clause.clauseId
                )
                fail(
                    `强制条款未被任何规则覆盖: ${clause.clauseId} (${clause.title})`
                )
            }
        }
    }

    const generatedRelative =
        config.generated?.packsFile ??
        'yunxiao-review-step/src/generated/packs.ts'
    const generatedAbs = path.resolve(root, generatedRelative)
    const expectedGenerated = generatePacksTs(loadedPacks, {root})
    if (!fs.existsSync(generatedAbs)) {
        const message = `嵌入式规则包文件不存在: ${generatedRelative}`
        pushUnique(report.ruleRenderMismatches, message)
        fail(message)
    } else {
        const actualGenerated = fs.readFileSync(generatedAbs, 'utf8')
        if (
            normalizeNewlines(actualGenerated) !==
            normalizeNewlines(expectedGenerated)
        ) {
            const message = `嵌入式规则包文件与规则包渲染结果不一致: ${generatedRelative}`
            pushUnique(report.ruleRenderMismatches, message)
            fail(message)
        }
    }

    for (const skillConfig of config.skills) {
        const specState = specStates.get(skillConfig.specId)
        const packState = packStates.find(
            state => state.pack.manifest.id === skillConfig.packId
        )
        const skillPathAbs = path.resolve(root, skillConfig.path)
        if (!fs.existsSync(skillPathAbs)) {
            const message = `设计技能 ${skillConfig.id} 文件不存在: ${skillConfig.path}`
            pushUnique(report.skillRefMismatches, message)
            fail(message)
            continue
        }
        const skillContent = fs.readFileSync(skillPathAbs, 'utf8')
        const skillContentLower = skillContent.toLowerCase()
        if (!specState) {
            const message = `设计技能 ${skillConfig.id} 引用了未配置的规范: ${skillConfig.specId}`
            pushUnique(report.skillRefMismatches, message)
            fail(message)
        }
        if (!packState) {
            const message = `设计技能 ${skillConfig.id} 引用了未加载的规则包: ${skillConfig.packId}`
            pushUnique(report.skillRefMismatches, message)
            fail(message)
        }
        if (specState) {
            const expectedSpecVersion = specState.index.version
            const expectedHash = specState.actualHash ?? specState.index.sha256
            if (
                skillConfig.specVersion &&
                !versionsEqual(skillConfig.specVersion, expectedSpecVersion)
            ) {
                const message = `设计技能 ${skillConfig.id} 在 sync-config 的 specVersion (${skillConfig.specVersion}) 与规范版本 (${expectedSpecVersion}) 不一致`
                pushUnique(report.skillRefMismatches, message)
                fail(message)
            }
            if (!skillContent.includes(specState.index.document)) {
                const message = `设计技能 ${skillConfig.id} 未引用规范文档: ${specState.index.document}`
                pushUnique(report.skillRefMismatches, message)
                fail(message)
            }
            if (!skillContentLower.includes(expectedSpecVersion.toLowerCase())) {
                const message = `设计技能 ${skillConfig.id} 未引用规范版本: ${expectedSpecVersion}`
                pushUnique(report.skillRefMismatches, message)
                fail(message)
            }
            if (!skillContentLower.includes(expectedHash.toLowerCase())) {
                const message = `设计技能 ${skillConfig.id} 未引用或不匹配规范 SHA-256: ${expectedHash}`
                pushUnique(report.skillRefMismatches, message)
                fail(message)
            }
        }
        if (packState) {
            const expectedPackVersion = packState.pack.manifest.version
            if (
                skillConfig.packVersion &&
                skillConfig.packVersion !== expectedPackVersion
            ) {
                const message = `设计技能 ${skillConfig.id} 在 sync-config 的 packVersion (${skillConfig.packVersion}) 与规则包版本 (${expectedPackVersion}) 不一致`
                pushUnique(report.skillRefMismatches, message)
                fail(message)
            }
            const refPattern = new RegExp(
                `${escapeRegExp(skillConfig.packId)}@(\\d+\\.\\d+\\.\\d+)`,
                'g'
            )
            const versionsInSkill: string[] = []
            let match: RegExpExecArray | null
            while ((match = refPattern.exec(skillContent)) !== null) {
                versionsInSkill.push(match[1])
            }
            if (versionsInSkill.length === 0) {
                const message = `设计技能 ${skillConfig.id} 未引用规则包版本 ${skillConfig.packId}@${expectedPackVersion}`
                pushUnique(report.skillRefMismatches, message)
                fail(message)
            } else if (
                versionsInSkill.some(version => version !== expectedPackVersion)
            ) {
                const message = `设计技能 ${skillConfig.id} 引用的规则包版本 (${versionsInSkill.join(
                    ', '
                )}) 与当前版本 (${expectedPackVersion}) 不一致`
                pushUnique(report.skillRefMismatches, message)
                fail(message)
            }
        }
    }

    report.ok = failures === 0 && report.docHashMatches
    return report
}

export const checkSpecSync = runSpecSyncCheck

export function formatSpecSyncReport(report: SpecSyncReport): string {
    const lines: string[] = [
        `规范同步门禁: ${report.ok ? 'PASS' : 'FAIL'}`,
        `docHashMatches: ${report.docHashMatches}`
    ]
    const sections: Array<[string, string[]]> = [
        ['缺失强制条款覆盖', report.missingClauseCoverage],
        ['未知 specClause 引用', report.unknownClauseRefs],
        ['规则渲染/嵌入不一致', report.ruleRenderMismatches],
        ['设计技能引用不一致', report.skillRefMismatches],
        ['详情', report.details]
    ]
    for (const [title, items] of sections) {
        if (items.length === 0) {
            continue
        }
        lines.push(`${title}:`)
        for (const item of items) {
            lines.push(`  - ${item}`)
        }
    }
    return `${lines.join('\n')}\n`
}

interface CliOptions {
    root: string
    json: boolean
    help: boolean
}

function parseArgs(argv: string[]): CliOptions {
    const options: CliOptions = {root: REPO_ROOT, json: false, help: false}
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i]
        if (arg === '--root' && argv[i + 1]) {
            options.root = argv[++i]
        } else if (arg.startsWith('--root=')) {
            options.root = arg.slice('--root='.length)
        } else if (arg === '--json') {
            options.json = true
        } else if (arg === '--help' || arg === '-h') {
            options.help = true
        }
    }
    return options
}

function printHelp(): void {
    process.stdout.write(
        [
            'Usage: ts-node scripts/check-spec-sync.ts [options]',
            '',
            'Options:',
            '  --root <dir>   仓库根目录（默认自动推导）',
            '  --json         以 JSON 输出 SpecSyncReport',
            '  --help         显示帮助',
            ''
        ].join('\n')
    )
}

function main(): number {
    const options = parseArgs(process.argv.slice(2))
    if (options.help) {
        printHelp()
        return 0
    }
    const report = runSpecSyncCheck({root: options.root})
    if (options.json) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    } else {
        process.stdout.write(formatSpecSyncReport(report))
    }
    return report.ok ? 0 : 1
}

if (require.main === module) {
    process.exitCode = main()
}

export {main, parseArgs}
