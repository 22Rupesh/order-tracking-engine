// Dedicated worker entrypoint: API disabled, BullMQ workers + schedulers enabled.
process.env.RUN_API = 'false';
await import('./server.js');
