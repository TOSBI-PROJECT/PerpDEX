// Run by pm2-runtime: one process per backend entry point, each restarted on its own.
module.exports = {
    apps: ['api', 'indexer', 'keeper'].map((name) => ({
        name,
        cwd: __dirname,
        script: `dist/${name}/main.js`,
        // Both files are absent on Railway, where the variables come from the service.
        node_args: '--env-file-if-exists=../.dev.vars --env-file-if-exists=.env',
        // Keeps restarting with a growing delay (up to 15 s), so an RPC or database outage does not stop a process for good.
        exp_backoff_restart_delay: 100,
    })),
};
