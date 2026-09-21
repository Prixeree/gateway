FROM node:22-slim

# Install build dependencies for better-sqlite3 native compilation
RUN apt-get update && apt-get install -y python3 make g++ && rm -rf /var/lib/apt/lists/*

# Hugging Face runs containers with UID 1000. Create non-root user.
RUN useradd -m -u 1000 appuser

WORKDIR /app

# Copy package files and install production dependencies
COPY package*.json ./
RUN npm install --omit=dev

# Copy application files
COPY . .

# Ensure data and auth directories exist and permissions belong to appuser (UID 1000)
RUN mkdir -p data auth_info && chown -R appuser:appuser /app

USER appuser

# Hugging Face Spaces default port
ENV PORT=7860
ENV NODE_ENV=production

EXPOSE 7860

CMD ["npm", "start"]
