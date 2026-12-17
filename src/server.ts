import { Server } from 'http';
import app from './app';
import config from './app/config';
import { assertSafeEnvironment } from './app/config/environment';
import { startApiMaintenance } from './app/modules/externalApi/externalApi.maintenance';

process.on('uncaughtException', (err) => {
  console.error(err);
  process.exit(1);
});

try {
  assertSafeEnvironment(process.env);
} catch (e) {
  console.error(`Invalid environment configuration: ${e instanceof Error ? e.message : e}`);
  process.exit(1);
}

let server: Server | null = null;

async function startServer() {
  server = app.listen(config.port, () => {
    console.log(`🎯 Server listening on port: ${config.port}`);
    startApiMaintenance();
  });

  process.on('unhandledRejection', (error) => {
    if (server) {
      server.close(() => {
        console.log(error);
        process.exit(1);
      });
    } else {
      process.exit(1);
    }
  });
}



startServer();

process.on('SIGTERM', () => {
  if (server) {
    server.close();
  }
});



