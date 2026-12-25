import * as crypto from 'crypto'
import {expect} from 'chai'
import {
    applyPromptOverrides,
    computeConfiguredPromptHash,
    getPathInstructionsForPack,
    pathInstructionMatches
} from '../src/prompt_override'
import type {PathInstruction, PromptOverride} from '../src/types'

function sha256(text: string): string {
    return crypto.createHash('sha256').update(text).digest('hex')
}

function override(
    strategy: PromptOverride['strategy'],
    content: string
): PromptOverride {
    return {strategy, content}
}

describe('prompt_override', () => {
    describe('pathInstructionMatches', () => {
        const instruction = (path: string): PathInstruction => ({
            path,
            instructions: {}
        })

        it('matches normalized file paths against globs', () => {
            expect(
                pathInstructionMatches(
                    instruction('**/*Payment.php'),
                    'src/Pay/Payment.php'
                )
            ).to.equal(true)
            expect(
                pathInstructionMatches(
                    instruction('**/*Payment.php'),
                    './src\\\\Pay\\\\Payment.php'
                )
            ).to.equal(true)
            expect(
                pathInstructionMatches(
                    instruction('**/*Payment.php'),
                    'src/Pay/RefundService.php'
                )
            ).to.equal(false)
            expect(
                pathInstructionMatches(instruction('src/Pay/**'), 'src/Pay/a.php')
            ).to.equal(true)
        })

        it('returns false for empty or missing file paths', () => {
            expect(
                pathInstructionMatches(instruction('**/*.php'), '')
            ).to.equal(false)
            expect(
                pathInstructionMatches(
                    instruction('**/*.php'),
                    undefined as unknown as string
                )
            ).to.equal(false)
        })
    })

    describe('getPathInstructionsForPack', () => {
        const pathInstructions: PathInstruction[] = [
            {
                path: '**/*Payment.php',
                instructions: {
                    payment: override('replace', 'payment replace'),
                    'privacy-security': override('append', 'privacy append')
                }
            },
            {
                path: 'src/Pay/**',
                instructions: {
                    payment: override('append', 'pay append')
                }
            },
            {
                path: '**/*.md',
                instructions: {
                    payment: override('append', 'docs append')
                }
            }
        ]

        it('returns only matching instructions for the requested pack', () => {
            const matches = getPathInstructionsForPack(
                pathInstructions,
                'payment',
                'src/Pay/Payment.php'
            )
            expect(matches).to.have.length(2)
            expect(matches.map(item => item.instruction.path)).to.deep.equal([
                '**/*Payment.php',
                'src/Pay/**'
            ])
            expect(matches.map(item => item.override.content)).to.deep.equal([
                'payment replace',
                'pay append'
            ])
        })

        it('does not leak instructions from other packs', () => {
            const privacyMatches = getPathInstructionsForPack(
                pathInstructions,
                'privacy-security',
                'src/Pay/Payment.php'
            )
            expect(privacyMatches).to.have.length(1)
            expect(privacyMatches[0].override.content).to.equal('privacy append')

            const ghostMatches = getPathInstructionsForPack(
                pathInstructions,
                'ghost',
                'src/Pay/Payment.php'
            )
            expect(ghostMatches).to.deep.equal([])
        })

        it('returns empty when path instructions or file path are missing', () => {
            expect(
                getPathInstructionsForPack(undefined, 'payment', 'src/a.php')
            ).to.deep.equal([])
            expect(
                getPathInstructionsForPack(pathInstructions, 'payment', undefined)
            ).to.deep.equal([])
            expect(
                getPathInstructionsForPack(pathInstructions, 'payment', '')
            ).to.deep.equal([])
            expect(
                getPathInstructionsForPack([], 'payment', 'src/a.php')
            ).to.deep.equal([])
        })

        it('skips instructions that do not contain the pack', () => {
            const matches = getPathInstructionsForPack(
                [
                    {
                        path: '**/*.php',
                        instructions: {
                            'privacy-security': override('append', 'other')
                        }
                    }
                ],
                'payment',
                'src/Pay/Payment.php'
            )
            expect(matches).to.deep.equal([])
        })
    })

    describe('applyPromptOverrides ordering', () => {
        it('applies pack-level then path-level overrides in order', () => {
            const result = applyPromptOverrides('BASE', {
                packId: 'payment',
                packInstructions: {
                    payment: override('prepend', 'PACK')
                },
                pathInstructions: [
                    {
                        path: '**/*Payment.php',
                        instructions: {
                            payment: override('append', 'PATH-1')
                        }
                    },
                    {
                        path: 'src/Pay/**',
                        instructions: {
                            payment: override('append', 'PATH-2')
                        }
                    }
                ],
                filePath: 'src/Pay/Payment.php'
            })
            expect(result.body).to.equal(
                'PACK\n\nBASE\n\nPATH-1\n\nPATH-2'
            )
            expect(result.applied).to.deep.equal([
                {
                    packId: 'payment',
                    strategy: 'prepend',
                    source: 'pack_instructions',
                    contentHash: sha256('PACK')
                },
                {
                    packId: 'payment',
                    strategy: 'append',
                    source: 'path_instructions',
                    path: '**/*Payment.php',
                    contentHash: sha256('PATH-1')
                },
                {
                    packId: 'payment',
                    strategy: 'append',
                    source: 'path_instructions',
                    path: 'src/Pay/**',
                    contentHash: sha256('PATH-2')
                }
            ])
            expect(result.effectivePromptHash).to.equal(sha256(result.body))
        })

        it('supports prepend, append and replace strategies', () => {
            expect(applyPromptOverrides('BASE', {
                packId: 'payment',
                packInstructions: {payment: override('prepend', 'P')}
            }).body).to.equal('P\n\nBASE')

            expect(applyPromptOverrides('BASE', {
                packId: 'payment',
                packInstructions: {payment: override('append', 'A')}
            }).body).to.equal('BASE\n\nA')

            const replaced = applyPromptOverrides('BASE', {
                packId: 'payment',
                packInstructions: {payment: override('replace', 'R')},
                pathInstructions: [
                    {
                        path: '**/*.php',
                        instructions: {
                            payment: override('append', 'A')
                        }
                    }
                ],
                filePath: 'src/Pay/Payment.php'
            })
            expect(replaced.body).to.equal('R\n\nA')
            expect(replaced.applied.map(item => item.strategy)).to.deep.equal([
                'replace',
                'append'
            ])
        })

        it('returns base body unchanged when no override matches', () => {
            const result = applyPromptOverrides('BASE', {
                packId: 'payment'
            })
            expect(result.body).to.equal('BASE')
            expect(result.applied).to.deep.equal([])
            expect(result.effectivePromptHash).to.equal(sha256('BASE'))
        })

        it('does not apply overrides for other packs', () => {
            const result = applyPromptOverrides('BASE', {
                packId: 'payment',
                packInstructions: {
                    'privacy-security': override('replace', 'OTHER')
                },
                pathInstructions: [
                    {
                        path: '**/*.php',
                        instructions: {
                            'privacy-security': override('replace', 'OTHER-PATH')
                        }
                    }
                ],
                filePath: 'src/Pay/Payment.php'
            })
            expect(result.body).to.equal('BASE')
            expect(result.applied).to.deep.equal([])
        })

        it('normalizes CRLF and trims the resulting body', () => {
            const result = applyPromptOverrides('  BASE\r\nLINE\r  ', {
                packId: 'payment'
            })
            expect(result.body).to.equal('BASE\nLINE')
            expect(result.effectivePromptHash).to.equal(sha256('BASE\nLINE'))
        })

        it('preserves surrounding content when appending or prepending', () => {
            const base = [
                '# pack',
                '## 1. 角色与边界',
                '## 3. 规则条款',
                '## 5. 输出契约',
                'review-finding/v1'
            ].join('\n')
            const result = applyPromptOverrides(base, {
                packId: 'payment',
                packInstructions: {
                    payment: override('append', 'EXTRA')
                }
            })
            expect(result.body).to.include('## 1. 角色与边界')
            expect(result.body).to.include('## 5. 输出契约')
            expect(result.body).to.include('review-finding/v1')
            expect(result.body.endsWith('EXTRA')).to.equal(true)
        })
    })

    describe('computeConfiguredPromptHash', () => {
        const packInstructions: Record<string, PromptOverride> = {
            payment: override('prepend', 'PACK')
        }
        const pathInstructions: PathInstruction[] = [
            {
                path: '**/*Payment.php',
                instructions: {
                    payment: override('append', 'PATH'),
                    'privacy-security': override('append', 'PRIV')
                }
            },
            {
                path: '**/*.md',
                instructions: {
                    payment: override('append', 'DOCS')
                }
            }
        ]

        it('is deterministic for the same configuration', () => {
            const options = {
                packId: 'payment',
                packInstructions,
                pathInstructions
            }
            const first = computeConfiguredPromptHash('BASE', options)
            const second = computeConfiguredPromptHash('BASE', options)
            expect(first).to.equal(second)
            expect(first).to.match(/^[a-f0-9]{64}$/)
        })

        it('changes when base body or overrides change', () => {
            const base = computeConfiguredPromptHash('BASE', {
                packId: 'payment',
                packInstructions,
                pathInstructions
            })
            expect(
                computeConfiguredPromptHash('BASE-2', {
                    packId: 'payment',
                    packInstructions,
                    pathInstructions
                })
            ).to.not.equal(base)
            expect(
                computeConfiguredPromptHash('BASE', {
                    packId: 'payment',
                    packInstructions: {
                        payment: override('prepend', 'PACK-CHANGED')
                    },
                    pathInstructions
                })
            ).to.not.equal(base)
            expect(
                computeConfiguredPromptHash('BASE', {
                    packId: 'payment',
                    packInstructions,
                    pathInstructions: [
                        {
                            path: '**/*Payment.php',
                            instructions: {
                                payment: override('replace', 'PATH')
                            }
                        }
                    ]
                })
            ).to.not.equal(base)
            expect(
                computeConfiguredPromptHash('BASE', {
                    packId: 'payment',
                    packInstructions,
                    pathInstructions: []
                })
            ).to.not.equal(base)
        })

        it('ignores overrides for other packs', () => {
            const withPrivacy = computeConfiguredPromptHash('BASE', {
                packId: 'payment',
                packInstructions: {
                    payment: override('prepend', 'PACK')
                },
                pathInstructions: [
                    {
                        path: '**/*.php',
                        instructions: {
                            payment: override('append', 'PATH'),
                            'privacy-security': override('append', 'PRIV')
                        }
                    }
                ]
            })
            const withoutPrivacy = computeConfiguredPromptHash('BASE', {
                packId: 'payment',
                packInstructions: {
                    payment: override('prepend', 'PACK')
                },
                pathInstructions: [
                    {
                        path: '**/*.php',
                        instructions: {
                            payment: override('append', 'PATH')
                        }
                    }
                ]
            })
            expect(withPrivacy).to.equal(withoutPrivacy)
        })

        it('does not depend on filePath and includes unmatched path instructions', () => {
            const hash = computeConfiguredPromptHash('BASE', {
                packId: 'payment',
                pathInstructions
            })
            const viaApply = applyPromptOverrides('BASE', {
                packId: 'payment',
                pathInstructions,
                filePath: 'src/Pay/Payment.php'
            })
            expect(hash).to.not.equal(viaApply.effectivePromptHash)
            expect(
                computeConfiguredPromptHash('BASE', {
                    packId: 'payment',
                    pathInstructions: pathInstructions
                })
            ).to.equal(hash)
        })
    })
})
