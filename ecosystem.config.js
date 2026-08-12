module.exports = {
  apps: [
    {
      name: 'wa-notifier',
      script: 'server.js',
      cwd: __dirname, // ensures .env, config.json, sessions/, log/ all resolve relative to this project folder

      // IMPORTANT: keep this at 1 instance / fork mode. Each session already runs its own
      // headless Chromium under the hood, and the app has its own single-instance lock
      // (.wa-notifier.lock) specifically to prevent duplicate/orphaned WhatsApp sessions —
      // pm2 cluster mode (-i > 1) would just cause the 2nd+ instances to exit immediately.
      instances: 1,
      exec_mode: 'fork',

      // IMPORTANT: leave watch off. The app writes to config.json, sessions/**, and its own
      // log file continuously — a watcher restarting on those changes causes exactly the
      // "unrecognized session folder" issue from earlier. If you ever do need --watch for
      // something else, at minimum exclude these paths (see ignore_watch below, unused while
      // watch is false, kept here as a template if you turn it on later).
      watch: false,
      ignore_watch: ['node_modules', 'config.json', 'config.json.tmp', 'sessions', '.wa-notifier.lock', 'log'],

      autorestart: true,
      max_memory_restart: '500M', // each session's Chromium adds up — adjust to your server's RAM

      // pm2's own stdout/stderr capture (separate from the app's own winston log at LOG_PATH)
      out_file: './pm2-out.log',
      error_file: './pm2-error.log',
      time: true,
    },
  ],
};