FROM node:22-bookworm

WORKDIR /app

# Install Python 3, pip, dan dependensi sistem untuk browser
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    python3-pip \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Install Camoufox, dependency sistem Playwright/Firefox, dan binary Camoufox
RUN pip3 install --no-cache-dir --break-system-packages -U "camoufox[geoip]" \
    && python3 -m playwright install-deps \
    && python3 -m camoufox fetch

# Install dependensi Node.js dan build aplikasi
COPY package*.json ./
RUN npm ci

COPY . .
RUN npm run build

ENV NODE_ENV=production
ENV PORT=3636
EXPOSE 3636

CMD ["npm", "start"]
