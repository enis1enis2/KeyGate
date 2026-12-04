import path from 'path';
import type { FastifyPluginAsync } from 'fastify';
import { CONFIG } from '../config.js';
import { getDb, ApiKeyRepo } from '../db/index.js';
import { backupBaseName, defaultBackupDir, getBackupOpsStatus, lastBackupInfo, lastBackupSize } from '../db/backup.js';

export const healthRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/healthz', async (request, reply) => {
    let dbStatus = 'ok';
    let activeKeys = 0;

    try {
      const db = getDb();
      db.prepare('SELECT 1').get();
      activeKeys = ApiKeyRepo.getAll().filter((k) => k.is_active).length;
    } catch {
      // DECISION: The probe stays unauthenticated, so it must not echo driver error text
      // (which can include filesystem paths) to an anonymous caller. Detail goes to the
      // server log only.
      dbStatus = 'error';
      console.error('[Health] Database probe failed on /healthz');
    }

    const isHealthy = dbStatus === 'ok';
    const backup = lastBackupInfo(defaultBackupDir(CONFIG.dbPath), backupBaseName(CONFIG.dbPath));
    const ops = getBackupOpsStatus(CONFIG.dbPath, { staleAfterHours: CONFIG.backup.staleAfterHours });
    return reply.status(isHealthy ? 200 : 503).send({
      status: isHealthy ? 'healthy' : 'unhealthy',
      uptimeSeconds: Math.floor(process.uptime()),
      database: dbStatus,
      activeKeys,
      // The probe is unauthenticated: expose only the file name, never the host's absolute path.
      lastBackupPath: backup.path ? path.basename(backup.path) : null,
      lastBackupAgeSeconds: backup.ageMs === null ? null : Math.floor(backup.ageMs / 1000),
      lastBackupSizeBytes: lastBackupSize(defaultBackupDir(CONFIG.dbPath), backupBaseName(CONFIG.dbPath)),
      backup: {
        count: ops.count,
        totalBytes: ops.totalBytes,
        freeBytes: ops.freeBytes,
        stale: ops.stale,
        schedulerRunning: ops.schedulerRunning,
        nextRunAt: ops.nextRunAt,
        lastSuccessAt: ops.lastSuccessAt,
        lastVerifiedAt: ops.lastVerifiedAt,
        verificationOk: ops.lastVerifyError === null && ops.lastVerifiedAt !== null,
      },
      timestamp: new Date().toISOString(),
    });
  });
};
