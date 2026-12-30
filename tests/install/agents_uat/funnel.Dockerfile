# TEST ONLY. A stand-in for the pinned tailscale image: local TLS, Funnel-like proxying, `tailscale` answers.
FROM node:24-slim
COPY funnel.js server.crt server.key /fake/
RUN printf '#!/bin/sh\nexec node /fake/funnel.js "$@"\n' > /usr/local/bin/tailscale && chmod 0755 /usr/local/bin/tailscale \
    && chmod 0644 /fake/*
ENTRYPOINT ["node", "/fake/funnel.js", "serve"]
