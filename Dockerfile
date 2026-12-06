# REYBOT — the terminal's own server. The image parses every module and builds
# the site with `node build/check.mjs`, then serves `dist/` beside the Gemini
# proxy in server/index.mjs. The key arrives as an environment variable from the
# app's registered keys and is never written into the image or into the page.
FROM node:22-slim

WORKDIR /app

COPY . .

RUN node build/check.mjs && mkdir -p /app/state

ENV NODE_ENV=production
RUN chown -R node:node /app
USER node
EXPOSE 8080

CMD ["node", "server/index.mjs"]
