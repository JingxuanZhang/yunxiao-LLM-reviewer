import {buildAllPacks, PackValidationError, REPO_ROOT} from './lib/rule-packs'

interface CliOptions {
    root: string
    writePrompt: boolean
    writeGenerated: boolean
    help: boolean
}

function parseArgs(argv: string[]): CliOptions {
    const options: CliOptions = {
        root: REPO_ROOT,
        writePrompt: true,
        writeGenerated: true,
        help: false
    }
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i]
        if (arg === '--root' && argv[i + 1]) {
            options.root = argv[++i]
        } else if (arg.startsWith('--root=')) {
            options.root = arg.slice('--root='.length)
        } else if (arg === '--no-write-prompts') {
            options.writePrompt = false
        } else if (arg === '--no-write-generated') {
            options.writeGenerated = false
        } else if (arg === '--help' || arg === '-h') {
            options.help = true
        }
    }
    return options
}

function printHelp(): void {
    process.stdout.write(
        [
            'Usage: ts-node scripts/build-rule-packs.ts [options]',
            '',
            'Options:',
            '  --root <dir>            仓库根目录（默认自动推导）',
            '  --no-write-prompts      不写回 prompt.md，仅校验',
            '  --no-write-generated    不写入 src/generated/packs.ts',
            '  --help                  显示帮助',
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
    try {
        const result = buildAllPacks({
            root: options.root,
            writePrompt: options.writePrompt,
            writeGenerated: options.writeGenerated
        })
        process.stdout.write(
            `规则包构建完成: ${result.packs.length} 个包，嵌入文件: ${result.generatedFile}\n`
        )
        for (const pack of result.packs) {
            process.stdout.write(
                `  - ${pack.manifest.id}@${pack.manifest.version} promptHash=${pack.promptHash} rules=${pack.rules.length}\n`
            )
        }
        return 0
    } catch (error) {
        if (error instanceof PackValidationError) {
            process.stderr.write(`${error.message}\n`)
        } else {
            process.stderr.write(
                `规则包构建失败: ${
                    error instanceof Error ? error.message : String(error)
                }\n`
            )
        }
        return 1
    }
}

if (require.main === module) {
    process.exitCode = main()
}

export {main, parseArgs}
