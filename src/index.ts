import * as step from '@flow-step/step-toolkit'
import process from 'process'
import codeReview, {CodeReviewResult} from './code_review'
import {getParams} from './params'
import {createLogger, registerSecret} from './util/logger'

export async function runStep(): Promise<CodeReviewResult> {
    const params = getParams()
    registerSecret(params.dashscopeApikey)
    registerSecret(params.yunxiaoToken)
    const log = createLogger({
        secrets: [params.dashscopeApikey, params.yunxiaoToken].filter(
            (item): item is string =>
                typeof item === 'string' && item.length > 0
        )
    })
    log.info(`PIPELINE_ID=${params.pipelineID}`)
    log.info(`PIPELINE_NAME=${params.pipelineName}`)
    log.info(`BUILD_NUMBER=${params.buildNumber}`)
    log.info(`WORK_SPACE=${params.workSpace}`)
    log.info(`PROJECT_DIR=${params.projectDir}`)
    log.info(`BUILD_JOB_ID=${params.buildJobID}`)

    const result = await codeReview(params)
    const report = result.report
    log.info(
        `REVIEW_STATUS=${report.status} HIGH_RISK_COUNT=${report.countsByRisk.high} TOTAL_FINDINGS=${report.findings.length}`
    )
    if (report.highestRisk) {
        log.info(`HIGHEST_RISK=${report.highestRisk}`)
    }
    if (result.run.skipReason) {
        log.info(`SKIP_REASON=${result.run.skipReason}`)
    }
    for (const error of result.run.errors) {
        log.error(
            `REVIEW_ERROR category=${error.category}${
                error.file ? ` file=${error.file}` : ''
            }: ${error.message}`
        )
    }
    if (result.shouldFailStep) {
        log.error(
            'AI 审查基础设施不可用且 infraFailureMode=fail_step，步骤按配置失败退出。'
        )
    }

    const exportResult = (key: string, value: string): void => {
        try {
            step.exportEnvVar(key, value)
        } catch (error) {
            log.warn(
                `导出环境变量 ${key} 失败: ${
                    error instanceof Error ? error.message : String(error)
                }`
            )
        }
        if (process.env.FLOW_OUTPUT) {
            try {
                step.addOutput(`${key}=${value}`)
            } catch {
                // best effort output
            }
        }
    }
    exportResult('REVIEW_STATUS', report.status)
    exportResult('HIGH_RISK_COUNT', String(report.countsByRisk.high))
    exportResult('TOTAL_FINDINGS', String(report.findings.length))
    exportResult('REVIEW_RUN_ID', report.runId)
    return result
}

if (require.main === module) {
    runStep()
        .then(result => {
            if (result.shouldFailStep) {
                process.exitCode = 1
                return
            }
            step.success('run step successfully!')
        })
        .catch(function (err: Error) {
            step.error(err.message)
            process.exit(-1)
        })
}

export default runStep
