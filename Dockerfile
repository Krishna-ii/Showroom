FROM node:24-slim
WORKDIR /app
COPY package.json server.js backup.js index.html mobile.js ./
ENV HOST=0.0.0.0 DB=/data/data.db PORT=3000
VOLUME /data
EXPOSE 3000
CMD ["node","--no-warnings","server.js"]
