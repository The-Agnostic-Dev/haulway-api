import { many, type Db } from '../../lib/db.js';
import type { Actor } from '../../http/actor.js';

export interface AuditEntry {
  action: string;
  entityType: string;
  entityId: string;
  before?: unknown;
  after?: unknown;
  ip?: string;
}

function describe(actor: Actor): { id: string | null; role: string } {
  switch (actor.kind) {
    case 'staff':
      return { id: actor.userId, role: actor.role };
    case 'merchant_user':
      return { id: actor.userId, role: `merchant_${actor.merchantRole}` };
    case 'rider':
      return { id: actor.userId, role: 'rider' };
    case 'api_key':
      return { id: actor.keyId, role: 'api_key' };
    case 'user':
      return { id: actor.userId, role: 'user' };
    case 'service':
      return { id: null, role: `service:${actor.name}` };
  }
}

export async function audit(db: Db, actor: Actor, entry: AuditEntry) {
  const who = describe(actor);
  await db.query(
    `INSERT INTO audit_log (actor_id, actor_role, action, entity_type, entity_id, before, after, ip)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      who.id,
      who.role,
      entry.action,
      entry.entityType,
      entry.entityId,
      entry.before === undefined ? null : JSON.stringify(entry.before),
      entry.after === undefined ? null : JSON.stringify(entry.after),
      entry.ip ?? null,
    ],
  );
}

export interface AuditRow {
  id: number;
  actor_id: string | null;
  actor_name: string | null;
  actor_role: string;
  action: string;
  entity_type: string;
  entity_id: string;
  before: unknown;
  after: unknown;
  created_at: Date;
}

export function auditTrail(db: Db, entityType: string, entityId: string, limit = 100) {
  return many<AuditRow>(
    db,
    `SELECT a.*, u.full_name AS actor_name
       FROM audit_log a LEFT JOIN users u ON u.id = a.actor_id
      WHERE a.entity_type = $1 AND a.entity_id = $2
      ORDER BY a.id DESC LIMIT $3`,
    [entityType, entityId, limit],
  );
}
