# x402 merchant + facilitator image.  Keys are mounted, never baked in.
#   docker build -t jatah-merchant .
#   docker run -p 4021:4021 -v $PWD/.keys:/keys:ro -e MERCHANT=weather -e PUBLIC_URL=https://your.host jatah-merchant
FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY sdk ./sdk
COPY server ./server
COPY deployments ./deployments
ENV NETWORK=aevum JATAH_KEYS_DIR=/keys HOST=0.0.0.0 MERCHANT=weather
EXPOSE 4021 4022
USER node
CMD ["node", "server/merchant.mjs"]
