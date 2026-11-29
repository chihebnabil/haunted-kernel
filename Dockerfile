# Haunted Pipeline demo image. The greenhouse app is included and can be run with:
#   docker run -it --rm <image> node apps/greenhouse/dist/main.js
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/kernel/package.json packages/kernel/
COPY apps/pipeline/package.json apps/pipeline/
COPY apps/greenhouse/package.json apps/greenhouse/
RUN npm ci
COPY packages packages
COPY apps apps
RUN npm run build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production HAUNTED_HOST=0.0.0.0 HAUNTED_PORT=3000
# No runtime dependencies: copy only the built output, the static UI, and the workspace links.
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages/kernel/package.json packages/kernel/package.json
COPY --from=build /app/packages/kernel/dist packages/kernel/dist
COPY --from=build /app/apps/pipeline/package.json apps/pipeline/package.json
COPY --from=build /app/apps/pipeline/dist apps/pipeline/dist
COPY --from=build /app/apps/pipeline/public apps/pipeline/public
COPY --from=build /app/apps/greenhouse/package.json apps/greenhouse/package.json
COPY --from=build /app/apps/greenhouse/dist apps/greenhouse/dist
COPY --from=build /app/apps/greenhouse/demo.txt apps/greenhouse/demo.txt
USER node
EXPOSE 3000
CMD ["node", "apps/pipeline/dist/main.js"]
