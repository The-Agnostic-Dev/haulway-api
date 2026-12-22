import type { FastifyRequest } from 'fastify';
import { forbidden, unauthorized } from '../lib/errors.js';

export type StaffRole = 'ops' | 'support' | 'finance' | 'admin';
export type MerchantRole = 'owner' | 'manager' | 'staff';

export interface MerchantUser {
  kind: 'merchant_user';
  userId: string;
  merchantId: string;
  merchantRole: MerchantRole;
}
export interface RiderUser {
  kind: 'rider';
  userId: string;
  riderId: string;
}
export interface StaffUser {
  kind: 'staff';
  userId: string;
  role: StaffRole;
}
export interface ApiKeyActor {
  kind: 'api_key';
  keyId: string;
  merchantId: string;
  scopes: string[];
}
export interface ServiceActor {
  kind: 'service';
  name: string;
}
/** Signed in, but not a member of any merchant yet. */
export interface PlainUser {
  kind: 'user';
  userId: string;
}

export type Actor = MerchantUser | RiderUser | StaffUser | ApiKeyActor | ServiceActor | PlainUser;

/** Who did it, in the shape order events and the audit log store. */
export interface ActorRef {
  type: 'merchant' | 'rider' | 'staff' | 'api' | 'system' | 'recipient';
  id: string | null;
}

export const SYSTEM: ActorRef = { type: 'system', id: null };

export function refOf(actor: Actor): ActorRef {
  switch (actor.kind) {
    case 'merchant_user':
      return { type: 'merchant', id: actor.userId };
    case 'rider':
      return { type: 'rider', id: actor.riderId };
    case 'staff':
      return { type: 'staff', id: actor.userId };
    case 'api_key':
      return { type: 'api', id: actor.keyId };
    case 'user':
      return { type: 'merchant', id: actor.userId };
    case 'service':
      return { type: 'system', id: actor.name };
  }
}

export function requireActor(req: FastifyRequest): Actor {
  if (!req.actor) throw unauthorized();
  return req.actor;
}

export function requireUserId(req: FastifyRequest): string {
  const actor = requireActor(req);
  if ('userId' in actor) return actor.userId;
  throw forbidden('This needs a signed in person');
}

export function requireStaff(req: FastifyRequest, ...roles: StaffRole[]): StaffUser {
  const actor = requireActor(req);
  if (actor.kind !== 'staff') throw forbidden();
  if (roles.length && actor.role !== 'admin' && !roles.includes(actor.role)) {
    throw forbidden(`This needs one of these roles: ${roles.join(', ')}`);
  }
  return actor;
}

export function requireRider(req: FastifyRequest): RiderUser {
  const actor = requireActor(req);
  if (actor.kind !== 'rider') throw forbidden('This is only for riders');
  return actor;
}

const RANK: Record<MerchantRole, number> = { staff: 1, manager: 2, owner: 3 };

/** Merchant people and API keys. The scope only matters for API keys, the role only for people. */
export function requireMerchant(
  req: FastifyRequest,
  options: { scope?: string; role?: MerchantRole } = {},
): MerchantUser | ApiKeyActor {
  const actor = requireActor(req);
  if (actor.kind === 'api_key') {
    if (options.role) throw forbidden('This cannot be done with an API key');
    if (options.scope && !actor.scopes.includes(options.scope)) {
      throw forbidden(`This API key does not have the ${options.scope} scope`);
    }
    return actor;
  }
  if (actor.kind !== 'merchant_user') throw forbidden();
  if (options.role && RANK[actor.merchantRole] < RANK[options.role]) {
    throw forbidden(`This needs the ${options.role} role`);
  }
  return actor;
}

/** For screens shared by merchants and staff: null means every merchant. */
export function merchantFilter(req: FastifyRequest, requested?: string): string | null {
  const actor = requireActor(req);
  if (actor.kind === 'merchant_user' || actor.kind === 'api_key') return actor.merchantId;
  if (actor.kind === 'staff') return requested ?? null;
  throw forbidden();
}
