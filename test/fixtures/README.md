# Test Fixtures

本目录提供审查步骤本地验收与测试使用的共享夹具：

- `diffs/`：样例 unified diff（高危支付改动、混合改动、非支付改动、存量历史问题、忽略文件）。
- `repo/`：样例目标仓库内容，包含 `AGENTS.md`、`.aliyun/code/code_review.yaml`、业务知识与支付/非支付代码。
- `mock/llm/`：OpenAI 兼容接口 mock 响应（正常发现、无发现、限流、超时、非 JSON、不可用）。
- `mock/codeup/`：云效 Codeup OpenAPI mock 响应（MR 详情、补丁集、compare diff、文件内容、评论列表/创建、错误响应）。

## Mock 约定

### LLM（`mock/llm/`）

- `findings.valid.json` 与 `no-findings.json`：完整 `chat.completion` 响应体，`choices[0].message.content` 为 `review-finding/v1` JSON（可被 Markdown 代码块包裹）。
- `rate-limit.json`：OpenAI 风格错误体，对应 HTTP 429。
- `unavailable.json`：OpenAI 风格错误体，对应 HTTP 503。
- `non-json.json`：`chat.completion` 响应，但 `content` 为不可解析的非 JSON 文本。
- `timeout.json`：mock 行为描述（无响应体），测试辅助模块据此模拟请求超时，不访问真实网络。

### Codeup（`mock/codeup/`）

- 成功响应为接口响应体 JSON（不包裹 HTTP 状态）；`error-*.json` 为对应 HTTP 错误的响应体。
- `error-rate-limit.json` → HTTP 429；`error-forbidden.json` → HTTP 403；`error-server.json` → HTTP 500。
- 路径与字段对齐 `specs/001-payment-spec-ai-review/contracts/codeup-and-flow-integration.md`。

## 使用方式

测试辅助模块（`test/helpers/fixtures.ts`、`test/helpers/mocks.ts`）按相对路径加载本目录；本地 Docker 验收时挂载到 `/workspace/fixtures`。
