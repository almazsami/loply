// Adapted from di-sukharev/vibe.
import { defineConfig } from 'prisma/config'

import { localDatabaseUrl } from './src/local-db'

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
  },
  datasource: {
    url: process.env.DATABASE_URL ?? localDatabaseUrl,
  },
})
