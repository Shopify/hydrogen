FROM node:24.22.2-bookworm-slim@sha256:01d566e8d94d8c619591d78652babfccd3c6992a3dffa9ed5ab39e11cf6c70e9

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git ripgrep \
  && rm -rf /var/lib/apt/lists/*

RUN npm install -g opencode-ai@1.14.30 pnpm@10.33.0

RUN useradd --create-home --shell /bin/bash bench

WORKDIR /workspace
COPY opencode-runner.ts entrypoint.sh /runner/
RUN chown -R bench:bench /runner \
  && chmod +x /runner/entrypoint.sh

# No USER directive: the entrypoint starts as root to fix ownership of the
# anonymous node_modules volume, then drops to bench via setpriv.
ENTRYPOINT ["/runner/entrypoint.sh"]
