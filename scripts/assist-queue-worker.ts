/**
 * Box-side worker for the deferred assist queue. Run by a `systemd --user` timer about once a minute
 * (server/youtube-mining/deploy/assist-queue-worker.timer); exits immediately when nothing is pending.
 *
 * Needs SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in the environment (the box's env file). Never prints them.
 * Usage: npx tsx scripts/assist-queue-worker.ts
 */
import { createClient } from '@supabase/supabase-js';

import { requireEnv } from './lib/env';
import { runQueueWorker, type WorkerSupabase } from './lib/assistQueueWorker';

const apiBase = (process.env.MINING_API_SELF_BASE ?? 'http://127.0.0.1:8003').replace(/\/$/, '');

const supabase = createClient(requireEnv('SUPABASE_URL'), requireEnv('SUPABASE_SERVICE_ROLE_KEY'), {
  auth: { persistSession: false, autoRefreshToken: false },
});

runQueueWorker({ supabase: supabase as unknown as WorkerSupabase, apiBase, log: (m) => console.log(m) })
  .then((summary) => {
    if (summary.claimed > 0) console.log(JSON.stringify(summary));
  })
  .catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
