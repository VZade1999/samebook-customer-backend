import { ConfigService } from '@nestjs/config';
import { Sequelize } from 'sequelize';
import { initModels } from '../models/init-models';
import { DB_SERVER_VERSION, FALLBACK_MAX_IDLE_MS, MAX_IDLE_MS, RETRYABLE, SESSION_WAIT_TIMEOUT_S, isFresh } from './db-pool.rules';
// import { getParameters } from '../aws/ssm';


const NODE_ENV = process.env.NODE_ENV;

export const databaseProviders = [
  {
    inject: [ConfigService],
    provide: 'DATABASE_CONNECTION',
    useFactory: async (config: ConfigService): Promise<any> => {
      try {
        console.log('DB connection config', {
          name: config.get('DB_NAME'),
          user: config.get('DB_USER'),
          host: config.get('DB_HOST'),
        });
        // if (!NODE_ENV || NODE_ENV === 'local') {
        const sequelize = new Sequelize(
          config.get('DB_NAME') || '',
          config.get('DB_USER') || '',
          config.get('DB_PASS') || '',
          {
            dialect: config.get('DB_DIALECT') || 'mysql',
            host: config.get('DB_HOST'),
            dialectModule: require('mysql2'),
            port: config.get('DB_PORT') || 3306,
            define: {
              timestamps: true,
            },
            dialectOptions: {
              connectTimeout: 20000,
              enableKeepAlive: true,
              keepAliveInitialDelay: 0,
            },
            pool: {
              // Each serverless invocation gets its own pool, so a large max
              // buys nothing and just multiplies total connections opened
              // against the DB under concurrent cold starts.
              max: 3,
              min: 0,
              // The host allows 500 new connections an hour, so a quiet
              // connection is kept for reuse (see db-pool.rules.ts). Each one
              // asks the server for a longer timeout than its default 20 s,
              // and is checked by the clock before every reuse, so a dead
              // connection is never handed out (that is what hangs a query).
              idle: MAX_IDLE_MS,
              evict: 10000,
              acquire: 20000,
              validate: (conn: any) => !!connectionManager?._validate(conn) && isFresh(conn, Date.now()),
            },
            retry: { max: 3, match: [RETRYABLE] },
          },
        );
        // Read on the first query (not in Sequelize's types); see DB_SERVER_VERSION.
        (sequelize as any).options.databaseVersion = DB_SERVER_VERSION;
        const connectionManager: any = (sequelize as any).connectionManager;
        // Stamp when each connection comes back to the pool (for isFresh).
        const release = connectionManager.releaseConnection.bind(connectionManager);
        connectionManager.releaseConnection = (conn: any) => {
          if (conn) conn.__releasedAt = Date.now();
          return release(conn);
        };
        // Close connections that sat too long (the server copy may have been
        // asleep) BEFORE a request asks for one. Turning them away at hand-out
        // time instead makes the pool library open two replacements, not one.
        const getConnection = connectionManager.getConnection.bind(connectionManager);
        connectionManager.getConnection = async (options: any) => {
          const pool = connectionManager.pool;
          const stale = (pool?._availableObjects ?? []).filter((w: any) => !isFresh(w.resource, Date.now()));
          if (stale.length) {
            for (const w of stale) {
              // Don't wait on a server that may already be gone.
              w.resource.destroy?.();
              w.resource.stream?.destroy?.();
            }
            await Promise.all(stale.map((w: any) => pool.destroy(w.resource).catch(() => undefined)));
            await new Promise((resolve) => setImmediate(resolve));
          }
          return getConnection(options);
        };
        let opened = 0;
        sequelize.addHook('afterConnect', async (conn: any) => {
          opened += 1;
          conn.__maxIdleMs = FALLBACK_MAX_IDLE_MS;
          try {
            await new Promise<void>((resolve, reject) =>
              conn.query(`SET SESSION wait_timeout = ${SESSION_WAIT_TIMEOUT_S}`, (err: any) => (err ? reject(err) : resolve())),
            );
            conn.__maxIdleMs = MAX_IDLE_MS;
          } catch (err: any) {
            console.warn('[db] could not set the session timeout; keeping connections short', err?.message);
          }
          // Shows in the Vercel logs how many new connections each server copy opens.
          console.log(`[db] new database connection #${opened} in this server copy`);
        });
        const db = initModels(sequelize);

        return { db, sequelize };
      } catch (error) {
        throw error;
      }
    },
  },
];
