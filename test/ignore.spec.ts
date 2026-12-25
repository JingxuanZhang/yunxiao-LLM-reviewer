import {expect} from 'chai'
import {
    DEFAULT_IGNORE_PATTERNS,
    createIgnoreMatcher,
    matchGlobPattern,
    mergeIgnorePatterns,
    normalizeRepoPath,
    parseGlobList
} from '../src/ignore'

describe('ignore', () => {
    describe('normalizeRepoPath', () => {
        it('normalizes slashes and strips leading ./ and /', () => {
            expect(normalizeRepoPath('./src\\\\Pay//Payment.php')).to.equal(
                'src/Pay/Payment.php'
            )
            expect(normalizeRepoPath('/root-only.txt')).to.equal('root-only.txt')
            expect(normalizeRepoPath('  ././a/b  ')).to.equal('a/b')
            expect(normalizeRepoPath('a//b///c')).to.equal('a/b/c')
        })

        it('returns empty string for non-string or empty input', () => {
            expect(normalizeRepoPath(undefined as unknown as string)).to.equal('')
            expect(normalizeRepoPath('   ')).to.equal('')
            expect(normalizeRepoPath('/')).to.equal('')
        })
    })

    describe('DEFAULT_IGNORE_PATTERNS', () => {
        it('ignores common vendored, build and binary files by default', () => {
            const matcher = createIgnoreMatcher()
            expect(DEFAULT_IGNORE_PATTERNS).to.include('node_modules/**')
            expect(DEFAULT_IGNORE_PATTERNS).to.include('vendor/**')
            expect(matcher.isIgnored('node_modules/pkg/index.js')).to.equal(true)
            expect(matcher.isIgnored('vendor/lib.php')).to.equal(true)
            expect(matcher.isIgnored('dist/index.js')).to.equal(true)
            expect(matcher.isIgnored('package-lock.json')).to.equal(true)
            expect(matcher.isIgnored('assets/logo.png')).to.equal(true)
            expect(matcher.isIgnored('src/index.ts')).to.equal(false)
        })
    })

    describe('trailing slash directory patterns', () => {
        it('treats vendor/ as vendor/**', () => {
            const matcher = createIgnoreMatcher(['vendor/'])
            const result = matcher.match('vendor/dependency.php')
            expect(result.ignored).to.equal(true)
            expect(result.pattern).to.equal('vendor/')
            expect(result.reason).to.equal('matched ignore rule: vendor/')
            expect(matcher.isIgnored('src/vendor/dependency.php')).to.equal(false)
        })

        it('supports negation rules after directory patterns', () => {
            const matcher = createIgnoreMatcher([
                'vendor/',
                '!vendor/keep-this.php'
            ])
            expect(matcher.isIgnored('vendor/dependency.php')).to.equal(true)
            const kept = matcher.match('vendor/keep-this.php')
            expect(kept.ignored).to.equal(false)
            expect(kept.negated).to.equal(true)
            expect(kept.pattern).to.equal('!vendor/keep-this.php')
            expect(kept.reason).to.equal(
                're-included by negated rule: !vendor/keep-this.php'
            )
        })
    })

    describe('root-anchored and basename patterns', () => {
        it('anchors patterns beginning with / to the repository root', () => {
            const matcher = createIgnoreMatcher(['/root-only.txt'])
            expect(matcher.isIgnored('root-only.txt')).to.equal(true)
            expect(matcher.isIgnored('nested/root-only.txt')).to.equal(false)
        })

        it('matches basename patterns at any depth', () => {
            const matcher = createIgnoreMatcher(['*.log'])
            expect(matcher.isIgnored('app.log')).to.equal(true)
            expect(matcher.isIgnored('logs/deep/app.log')).to.equal(true)
            expect(matcher.isIgnored('logs/deep/app.txt')).to.equal(false)
            expect(matchGlobPattern('a/b/foo.log', '*.log')).to.equal(true)
        })

        it('supports double-star globs across directories', () => {
            const matcher = createIgnoreMatcher(['**/legacy/**'])
            expect(matcher.isIgnored('legacy/old.php')).to.equal(true)
            expect(matcher.isIgnored('src/legacy/old.php')).to.equal(true)
            expect(matcher.isIgnored('src/new.php')).to.equal(false)
        })
    })

    describe('negation rules', () => {
        it('lets the last matching rule win', () => {
            const reincludeLast = createIgnoreMatcher([
                '*.log',
                '!important.log'
            ])
            expect(reincludeLast.isIgnored('important.log')).to.equal(false)
            expect(reincludeLast.isIgnored('other.log')).to.equal(true)

            const ignoreLast = createIgnoreMatcher([
                '!important.log',
                '*.log'
            ])
            expect(ignoreLast.isIgnored('important.log')).to.equal(true)
        })

        it('returns ignore false without pattern when nothing matched', () => {
            const matcher = createIgnoreMatcher(['*.log'])
            expect(matcher.match('src/index.ts')).to.deep.equal({ignored: false})
            expect(matcher.match('')).to.deep.equal({ignored: false})
        })
    })

    describe('merge order', () => {
        it('merges default -> repo -> step patterns in order', () => {
            const merged = mergeIgnorePatterns({
                defaultPatterns: ['dist/**'],
                repoPatterns: ['vendor/', '!dist/keep.js'],
                stepPatterns: ['!vendor/keep-this.php']
            })
            expect(merged).to.deep.equal([
                'dist/**',
                'vendor/',
                '!dist/keep.js',
                '!vendor/keep-this.php'
            ])
        })

        it('uses DEFAULT_IGNORE_PATTERNS when defaultPatterns is omitted', () => {
            const merged = mergeIgnorePatterns({
                repoPatterns: ['extra/**'],
                stepPatterns: ['step/**']
            })
            expect(merged.slice(0, DEFAULT_IGNORE_PATTERNS.length)).to.deep.equal(
                DEFAULT_IGNORE_PATTERNS
            )
            expect(merged.slice(-2)).to.deep.equal(['extra/**', 'step/**'])
        })

        it('applies repo and step negation over default patterns', () => {
            const matcher = createIgnoreMatcher({
                defaultPatterns: ['dist/**'],
                repoPatterns: ['!dist/keep.js', 'vendor/'],
                stepPatterns: ['!vendor/keep-this.php']
            })
            expect(matcher.isIgnored('dist/drop.js')).to.equal(true)
            expect(matcher.isIgnored('dist/keep.js')).to.equal(false)
            expect(matcher.isIgnored('vendor/drop.php')).to.equal(true)
            expect(matcher.isIgnored('vendor/keep-this.php')).to.equal(false)
        })

        it('uses only explicit patterns when an array is passed', () => {
            const matcher = createIgnoreMatcher(['*.log'])
            expect(matcher.isIgnored('node_modules/a.js')).to.equal(false)
            expect(matcher.rules).to.have.length(1)
        })
    })

    describe('invalid glob warnings', () => {
        it('warns without throwing for invalid patterns', () => {
            const warnings: string[] = []
            const tooLong = 'a'.repeat(70000)
            const matcher = createIgnoreMatcher({
                defaultPatterns: [],
                repoPatterns: [tooLong, '   ', '!'],
                warn: message => warnings.push(message)
            })
            expect(matcher.rules).to.have.length(0)
            expect(matcher.warnings).to.have.length(2)
            expect(matcher.warnings[0]).to.include('非法 glob 模式')
            expect(matcher.warnings[1]).to.include('忽略模式为空')
            expect(warnings).to.deep.equal(matcher.warnings)
        })

        it('keeps valid rules when an invalid rule is present', () => {
            const warnings: string[] = []
            const matcher = createIgnoreMatcher({
                defaultPatterns: ['*.log'],
                repoPatterns: ['!'],
                warn: message => warnings.push(message)
            })
            expect(matcher.rules).to.have.length(1)
            expect(warnings).to.have.length(1)
            expect(matcher.isIgnored('app.log')).to.equal(true)
        })
    })

    describe('parseGlobList', () => {
        it('parses newline separated strings and trims entries', () => {
            expect(parseGlobList(' a/** \r\n\n b/** ')).to.deep.equal([
                'a/**',
                'b/**'
            ])
            expect(parseGlobList([' a/** ', '', '  ', 'b/**'])).to.deep.equal([
                'a/**',
                'b/**'
            ])
        })
    })

    describe('matchGlobPattern', () => {
        it('returns false for empty or invalid patterns', () => {
            expect(matchGlobPattern('', '*.log')).to.equal(false)
            expect(matchGlobPattern('a.log', '')).to.equal(false)
            expect(matchGlobPattern('a.log', 'a'.repeat(70000))).to.equal(false)
        })
    })
})
