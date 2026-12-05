import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import process from 'node:process'
import { dbSchema } from './src/game/dbSchema.js'

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  // Refuse to build with a malformed VITE_SUPABASE_DB_SCHEMA (a typo such as
  // "WTF") instead of shipping a build that would read another schema.
  // Unset keeps today's behaviour ("public").
  dbSchema(loadEnv(mode, process.cwd(), 'VITE_').VITE_SUPABASE_DB_SCHEMA)
  return {
    plugins: [react()],
  }
})
