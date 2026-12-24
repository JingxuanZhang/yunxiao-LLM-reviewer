FROM node:18-bookworm

ENV NPM_CONFIG_REGISTRY=https://registry.npmmirror.com \
    REVIEW_FIXTURES_DIR=/workspace/fixtures \
    REPO_ROOT_IN_CONTAINER=/workspace/repo

WORKDIR /workspace/yunxiao-review-step

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY . .

CMD ["sleep", "infinity"]
