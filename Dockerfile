FROM node:20-alpine
RUN apk add --no-cache curl
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.js oci.js autobots.js bedrock.js search-providers.js ./
COPY public ./public
ENV PORT=3000
EXPOSE 3000
VOLUME ["/data"]
CMD ["node", "server.js"]
