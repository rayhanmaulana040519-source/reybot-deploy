# REYBOT — the terminal's own server. The image parses every module and builds
# the site with `node build/check.mjs`, then serves `dist/` beside the Gemini
# proxy in server/index.mjs. The key arrives as an environment variable from the
# app's registered keys and is never written into the image or into the page.
FROM node:22-slim

WORKDIR /app

COPY . .

RUN node build/check.mjs && mkdir -p /app/state

ENV NODE_ENV=production \
    EXECUTION_MODE=TESTNET \
    LIVE_TRADING_ARMED=false \
    EXCHANGE_VENUE=BINANCE_SPOT \
    GEMINI_MODEL_LITE=gemini-3.5-flash-lite \
    REYBOT_MODEL_ROUTER_CONFIG=config/model_router_gemini_free.json \
    REYBOT_STATE_DIR=/app/state \
    REYBOT_RUNTIME=READ_ONLY \
    REYBOT_POLICY_PATH=/app/config/risk_policy_micro.json
RUN chown -R node:node /app
USER node
EXPOSE 8080

CMD ["node", "server/index.mjs"]
