import * as crypto from 'crypto'
import {matchGlobPattern, normalizeRepoPath} from './ignore'
import type {PathInstruction, PromptOverride} from './types'

export interface AppliedPromptOverride {
    packId: string
    strategy: PromptOverride['strategy']
    source: 'pack_instructions' | 'path_instructions'
    path?: string
    contentHash: string
}

export interface PromptOverrideResult {
    body: string
    applied: AppliedPromptOverride[]
    effectivePromptHash: string
}

export interface ApplyPromptOverridesOptions {
    packId: string
    packInstructions?: Record<string, PromptOverride>
    pathInstructions?: PathInstruction[]
    filePath?: string
}

function hashText(text: string): string {
    return crypto.createHash('sha256').update(text).digest('hex')
}

function applySingle(
    body: string,
    override: PromptOverride
): string {
    switch (override.strategy) {
        case 'prepend':
            return `${override.content}\n\n${body}`
        case 'append':
            return `${body}\n\n${override.content}`
        case 'replace':
            return override.content
        default:
            return body
    }
}

export function pathInstructionMatches(
    instruction: PathInstruction,
    filePath: string
): boolean {
    if (!filePath) {
        return false
    }
    return matchGlobPattern(normalizeRepoPath(filePath), instruction.path)
}

export function getPathInstructionsForPack(
    pathInstructions: PathInstruction[] | undefined,
    packId: string,
    filePath?: string
): Array<{instruction: PathInstruction; override: PromptOverride}> {
    const result: Array<{instruction: PathInstruction; override: PromptOverride}> = []
    if (!pathInstructions || !filePath) {
        return result
    }
    for (const instruction of pathInstructions) {
        if (!pathInstructionMatches(instruction, filePath)) {
            continue
        }
        const override = instruction.instructions[packId]
        if (!override) {
            continue
        }
        result.push({instruction, override})
    }
    return result
}

export function applyPromptOverrides(
    baseBody: string,
    options: ApplyPromptOverridesOptions
): PromptOverrideResult {
    let body = baseBody
    const applied: AppliedPromptOverride[] = []

    const packLevel = options.packInstructions?.[options.packId]
    if (packLevel) {
        body = applySingle(body, packLevel)
        applied.push({
            packId: options.packId,
            strategy: packLevel.strategy,
            source: 'pack_instructions',
            contentHash: hashText(packLevel.content)
        })
    }

    const pathMatches = getPathInstructionsForPack(
        options.pathInstructions,
        options.packId,
        options.filePath
    )
    for (const {instruction, override} of pathMatches) {
        body = applySingle(body, override)
        applied.push({
            packId: options.packId,
            strategy: override.strategy,
            source: 'path_instructions',
            path: instruction.path,
            contentHash: hashText(override.content)
        })
    }

    body = body.replace(/\r\n?/g, '\n').trim()
    return {
        body,
        applied,
        effectivePromptHash: hashText(body)
    }
}

export function computeConfiguredPromptHash(
    baseBody: string,
    options: {
        packId: string
        packInstructions?: Record<string, PromptOverride>
        pathInstructions?: PathInstruction[]
    }
): string {
    const parts: string[] = [baseBody]
    const packLevel = options.packInstructions?.[options.packId]
    if (packLevel) {
        parts.push(
            JSON.stringify({
                source: 'pack_instructions',
                strategy: packLevel.strategy,
                content: packLevel.content
            })
        )
    }
    for (const instruction of options.pathInstructions ?? []) {
        const override = instruction.instructions[options.packId]
        if (!override) {
            continue
        }
        parts.push(
            JSON.stringify({
                source: 'path_instructions',
                path: instruction.path,
                strategy: override.strategy,
                content: override.content
            })
        )
    }
    return hashText(parts.join('\n'))
}
