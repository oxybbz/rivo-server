'use strict';

require('dotenv').config();
const { createApp } = require('./app');

async function main() {
  const { server, db } = await createApp();
  const port = Number(process.env.PORT || 3000);
  server.listen(port, () => {
    console.log(`[rivo] server listening on port ${port} (db: ${db.mode})`);
    if (!process.env.DATABASE_URL) {
      console.log('[rivo] No DATABASE_URL set: using in-memory pg-mem. Data will be lost on restart.');
    }
    if (!process.env.GOOGLE_CLIENT_ID) {
      console.log('[rivo] GOOGLE_CLIENT_ID not set: Google login endpoint will return 503 until configured.');
    }
  });
}

main().catch((err) => {
  console.error('[rivo] failed to start:', err);
  process.exit(1);
});
