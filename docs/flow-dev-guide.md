# 云效 Flow 自定义步骤开发指南

本文档记录 `yunxiao-review-step` 的开发、校验、发布、密钥管理与本地 Docker 验收规范。

## 1. 代码基线与上游同步

- 上游仓库：`https://github.com/listener-He/yunxiao-LLM-reviewer`（MIT，保留 `LICENSE` 与版权声明）。
- 本工程为上游 fork / 二次开发工作目录，保留完整 Git 历史，并将上游配置为 `upstream` 远程。
- 首次参与开发前，请确认本地已配置 fork 仓库远程：

```bash
git remote -v
# 期望看到：
# upstream  https://github.com/listener-He/yunxiao-LLM-reviewer.git
# origin    <团队托管 fork 地址>
```

- 合并上游更新（按需执行，合并后重新跑构建与测试）：

```bash
git fetch upstream
git merge upstream/main
npm run check:spec-sync && npm run build && npm test
```

> **需要人工协助**：如果 `git remote -v` 中没有 `origin`（团队 fork 地址），先完成 GitHub/云效登录授权与 fork。
> - GitHub：安装并登录 `gh`（`gh auth login`），或在浏览器登录后打开上游仓库点击 **Fork**，再把 fork 地址加入本地：
>   ```bash
>   git remote add origin <fork 仓库地址>
>   git push -u origin main
>   ```
> - 使用内部 Codeup/Gitee 镜像时：在对应平台导入上游仓库（保留完整历史），再将地址设为 `origin`。

## 2. Flow 自定义步骤开发规范

### 2.1 步骤形态

- 步骤定义文件：`step.yaml`
  - `apiVersion`、`kind: DefaultJob`、`id`、`name`、`description`、`helpUrl`
  - `execution.executor: node`、`execution.main: dist/index.js`
  - `items`：步骤表单变量（模型/凭证、规则包、配置路径、忽略、知识、渐进披露/工具预算、并发、失败策略等）
- TypeScript 源码位于 `src/`，构建产物为单文件 `dist/index.js`（`@vercel/ncc` 打包）。
- 云效默认执行环境为 alinux3 容器，步骤内通过环境变量读取参数（变量名与 `step.yaml` 的 `items[].name` 一致，camelCase）。
- 兼容旧参数名：`modelName`、`yunxiaoToken`、`dashscopeApikey`、`aiBaseUrl`、`temperature`、`llmChatPrompt`。

### 2.2 `step.yaml` 约定

- 每个变量必须有 `label`、`name`、`type`、`description` 与合理默认值；密钥类变量使用密码类型（`password`）并提示引用 `${SECRET_VAR}`。
- 三个兼容/追加类变量 `llmChatPrompt`、`ignorePaths`、`knowledgePaths` 必须标注为“可选”，且均不得设置为必填：`llmChatPrompt` 仅兼容旧流水线并建议留空（留空使用规则包提示词）；`ignorePaths` 留空时仅使用仓库 `reviews.ignores`；`knowledgePaths` 留空时仅使用自动发现清单（由 `knowledgeDiscovery`/`includeDirectoryKnowledge` 控制）。
- 密钥解析优先级：步骤变量 `yunxiaoToken`/`dashscopeApikey` 可选；步骤变量非空且不是 `${YUNXIAO_TOKEN}`/`${BAILIAN_APIKEY}` 占位引用时优先使用；留空或为占位引用时回退读取流水线环境变量 `YUNXIAO_TOKEN`/`BAILIAN_APIKEY`；两者均未配置时不静默通过。
- 选项类变量使用云效支持的枚举/下拉类型与 `datasource`。
- 必要时使用 `showCondition` 控制联动展示。
- `apiVersion` 与控件 `type` 的具体取值以 `flow-cli step valid` 校验结果为准；若当前校验不接受现有写法，则收敛为 CLI 接受的官方语法并同步更新文档与测试。

### 2.3 日志与敏感信息

- 使用 `@flow-step/step-toolkit` 的 `info` / `error` / `success` 输出日志。
- 步骤结果导出（如 `REVIEW_STATUS`、`HIGH_RISK_COUNT`）仅作参考，**不自动批准或阻断合并**。
- 禁止在日志、报告、评论中输出 API Key、Token、证书内容、私密变量原值；错误信息与 URL 查询参数必须脱敏。

## 3. Flow-CLI 安装、登录与校验发布

### 3.1 安装

```bash
npm install -g @flow-step/flow-cli --registry=https://registry.npmmirror.com
flow-cli --version
```

### 3.2 登录云效（需要人工协助）

```bash
flow-cli login
```

> 该命令会打开浏览器或提示输入云效授权信息。**若未登录或登录过期，请先由有云效组织权限的成员完成 `flow-cli login` 授权**，再进行步骤校验与发布。

### 3.3 本地校验

```bash
cd yunxiao-review-step
flow-cli step valid
```

- 校验失败时根据输出修复 `step.yaml` 的字段/类型/必填项，不要跳过校验直接发布。
- 若需先构建产物，执行 `npm run build` 确保 `dist/index.js` 存在并与规则包同步。

### 3.4 发布步骤

```bash
cd yunxiao-review-step
npm run check:spec-sync
npm run build
npm run check:bundle
npm test
flow-cli step valid
flow-cli step publish --auto-version
```

- 本机 flow-cli 1.0.32 已支持 `--auto-version`（自动递增 patch 版本）；`npm run build` 会自动执行 `check:bundle`，校验 `dist/index.js` 包含当前规则包的 `ruleId`、规范版本/哈希与提示词正文且运行期不依赖外部 `../review-rules`。**禁止未经构建与 `check:bundle` 校验直接使用 `--skip-build` 发布**；如确需 `--skip-build`，必须先在最新代码上执行 `npm run build`（或 `npm run check:bundle`）并确认通过。
- 发布前必须通过 `check-spec-sync`（规范 ↔ 规则包 ↔ 设计技能一致）、构建、嵌入校验与测试。
- 已发布 `PaymentSpecReviewStep` v0.0.1（stepID 29989）的发布副本与当次 `dist` 哈希一致且包含规则嵌入证据记录于 `../specs/001-payment-spec-ai-review/acceptance/us2-published-bundle-evidence.md`；复核命令：`npm run check:bundle -- --bundle <发布副本>/dist/index.js`。修改 `step.yaml` 或源码后需重新构建并发布新版本。
- 发布后检查 `step.yaml` 中的步骤 `id`（须为团队实际步骤 ID）与流水线编辑页表单变量是否完整；可用 `flow-cli step list` 与 `flow-cli step get <sign> <version>` 核对已发布内容。

## 4. 私密变量与密钥管理

在云效流水线编辑页 **变量与缓存** 中配置以下私密变量（不要写入仓库、脚本或 `step.yaml` 默认值）：

| 变量名 | 用途 | 权限/说明 |
|--------|------|-----------|
| `YUNXIAO_TOKEN` | Codeup OpenAPI 访问 | 代码只读 + 合并请求读写 |
| `BAILIAN_APIKEY` | OpenAI 兼容模型 API Key | 仅用于模型调用 |

步骤参数中可直接留空或通过引用方式使用：

- `yunxiaoToken: ${YUNXIAO_TOKEN}`
- `dashscopeApikey: ${BAILIAN_APIKEY}`

解析优先级（`src/params.ts`）：

1. 步骤变量 `yunxiaoToken`/`dashscopeApikey` 非空且不是占位引用（`${YUNXIAO_TOKEN}`/`${BAILIAN_APIKEY}`）时优先使用步骤变量；
2. 步骤变量留空或为上述占位引用时，回退读取流水线环境变量 `YUNXIAO_TOKEN`/`BAILIAN_APIKEY`；
3. 两者均未配置时返回空串，日志/报告只显示未配置标记（脱敏为 `***configured***`），不会静默伪装为审查通过。

本地开发时可将密钥放入未提交的 `.env` 或通过 shell 环境变量注入；`.env*` 已在 `.gitignore` / `.dockerignore` 中排除。任何情况下都不要把真实密钥提交到 Git 历史或输出到日志。

## 5. 本地 Docker 验收

本地 Docker 环境用于在容器内 Node 18 环境复现构建、测试与本地审查，不依赖云效流水线。

### 5.1 前置条件

- 已安装 Docker Desktop / Docker Engine，并确保 Docker 守护进程已启动。
- 首次构建会安装 Node 依赖，请保证可访问 `https://registry.npmmirror.com`。

### 5.2 一键验收

```bash
cd yunxiao-review-step
bash scripts/docker-acceptance.sh all
```

等价于在容器内依次执行：

```bash
npm ci --no-audit --no-fund
npm run check:spec-sync
npm run build
npm test
```

### 5.3 常用子命令

```bash
bash scripts/docker-acceptance.sh install       # 仅安装依赖
bash scripts/docker-acceptance.sh spec-sync     # 规范同步门禁
bash scripts/docker-acceptance.sh build         # 构建规则包与 dist
bash scripts/docker-acceptance.sh test          # 运行测试
bash scripts/docker-acceptance.sh shell         # 进入容器 bash
bash scripts/docker-acceptance.sh down          # 清理容器与依赖卷
```

### 5.4 挂载目标仓库执行本地审查

`docker/docker-compose.yml` 默认将 `REPO_PATH` 挂载到容器 `/workspace/repo`（只读），将 `test/fixtures` 挂载到 `/workspace/fixtures`（只读）。

```bash
cd yunxiao-review-step
REPO_PATH=/path/to/target-repo bash scripts/docker-acceptance.sh local-review \
  --repo /workspace/repo \
  --base main \
  --head HEAD \
  --packs payment \
  --config .aliyun/code/code_review.yaml \
  --out /workspace/repo/review-report.md
```

Windows PowerShell 示例：

```powershell
$env:REPO_PATH = "E:\path\to\target-repo"
bash scripts/docker-acceptance.sh local-review --repo /workspace/repo --base main --head HEAD --packs payment --config .aliyun/code/code_review.yaml --out /workspace/repo/review-report.md
```

> 本地 runner 不调用 Codeup 评论接口；报告输出到 `--out` 指定文件或标准输出。

### 5.5 直接使用 docker compose

```bash
cd yunxiao-review-step
docker compose -f docker/docker-compose.yml build
docker compose -f docker/docker-compose.yml run --rm review-step bash
# 容器内：
npm run check:spec-sync && npm run build && npm test
```

### 5.6 云效登录相关校验

容器内默认不安装 `flow-cli`。如需执行 `flow-cli step valid`，可在宿主机或容器内安装：

```bash
npm install -g @flow-step/flow-cli --registry=https://registry.npmmirror.com
flow-cli login
flow-cli step valid
```

## 6. 常见问题

| 问题 | 处理方式 |
|------|----------|
| `flow-cli` 提示未登录/登录过期 | 执行 `flow-cli login` 完成云效授权后重试 |
| `step valid` 报 `apiVersion`/`type` 不合法 | 按 CLI 报错调整 `step.yaml` 为当前支持的写法 |
| Docker 连接失败 | 启动 Docker Desktop / Docker 服务，确认 `docker info` 可用 |
| `npm ci` 与 lockfile 不一致 | 在 `yunxiao-review-step/` 执行 `npm install --registry=https://registry.npmmirror.com` 更新 `package-lock.json` 后重试 |
| 规范同步门禁失败 | 按 `SpecSyncReport` 同步规范索引、规则包、`prompt.md`、包版本与设计技能引用，禁止跳过门禁 |
| `check:bundle` 失败 | 先执行 `npm run build` 重新生成 `src/generated/packs.ts` 与 `dist/index.js`，确认提示词包已嵌入且源码未在运行期读取外部 `../review-rules`，修复后再发布 |
| 推送时提示无权限 | 确认已完成 GitHub/云效登录授权并配置了正确 `origin` |
