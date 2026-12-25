#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

export REPO_PATH="${REPO_PATH:-${PROJECT_DIR}}"

cd "${PROJECT_DIR}"

COMPOSE=(docker compose -f docker/docker-compose.yml)

install_deps() {
    "${COMPOSE[@]}" run --rm --no-deps review-step \
        bash -lc 'npm ci --no-audit --no-fund'
}

usage() {
    cat <<'EOF'
Usage: scripts/docker-acceptance.sh <command> [args...]

Commands:
  all                 安装依赖并执行 check:spec-sync、build、test（默认）
  install             仅安装依赖（容器内 npm ci）
  spec-sync           执行 npm run check:spec-sync
  build               执行 npm run build
  test                执行 npm test
  local-acceptance    在容器内执行本地等价验收场景 3/4/5/6/10/11/12
  local-review [args] 在容器内执行 npm run review:local -- <args>
  shell               进入容器 bash
  up                  启动常驻容器
  down                停止并清理容器与依赖卷
  clean               清理容器、镜像与依赖卷

环境变量:
  REPO_PATH           挂载到容器 /workspace/repo 的宿主仓库路径（默认：本项目目录）
  FIXTURES_PATH       覆盖 fixture 挂载源路径（默认：./test/fixtures）

示例:
  scripts/docker-acceptance.sh all
  REPO_PATH=/path/to/repo scripts/docker-acceptance.sh local-review \
      --repo /workspace/repo --base main --head HEAD --packs payment \
      --config .aliyun/code/code_review.yaml --out /workspace/repo/review-report.md
EOF
}

cmd="${1:-all}"
if [[ $# -gt 0 ]]; then
    shift
fi

case "${cmd}" in
    all|build-test)
        install_deps
        "${COMPOSE[@]}" run --rm --no-deps review-step \
            bash -lc 'npm run check:spec-sync && npm run build && npm test'
        ;;
    install)
        install_deps
        ;;
    spec-sync)
        "${COMPOSE[@]}" run --rm --no-deps review-step \
            bash -lc 'npm run check:spec-sync'
        ;;
    build)
        "${COMPOSE[@]}" run --rm --no-deps review-step \
            bash -lc 'npm run build'
        ;;
    test)
        "${COMPOSE[@]}" run --rm --no-deps review-step \
            bash -lc 'npm test'
        ;;
    local-acceptance)
        "${COMPOSE[@]}" run --rm --no-deps review-step \
            bash -lc 'npm run build && npx ts-node scripts/local-acceptance.ts'
        ;;
    local-review)
        "${COMPOSE[@]}" run --rm --no-deps review-step \
            npm run review:local -- "$@"
        ;;
    shell)
        "${COMPOSE[@]}" run --rm --no-deps review-step bash
        ;;
    up)
        "${COMPOSE[@]}" up -d
        ;;
    down)
        "${COMPOSE[@]}" down -v
        ;;
    clean)
        "${COMPOSE[@]}" down -v --rmi local
        ;;
    -h|--help|help)
        usage
        ;;
    *)
        echo "Unknown command: ${cmd}" >&2
        usage >&2
        exit 1
        ;;
esac
