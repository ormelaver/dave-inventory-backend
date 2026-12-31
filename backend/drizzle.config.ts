import { defineConfig } from 'drizzle-kit';

// `npm run db:generate` compares `schema.ts` with the last snapshot in
// `drizzle/meta/` and writes the difference as a new SQL file in `drizzle/`.
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/platform/db/schema.ts',
  out: './drizzle',
});
