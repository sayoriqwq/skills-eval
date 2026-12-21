const DEFAULT_ROLES = ['viewer'];

export class SessionCache {
  constructor({ ttlMs = 60_000 } = {}) {
    this.ttlMs = ttlMs;
    this.store = new Map();
  }

  createSession(userId, initialRoles) {
    const roles = initialRoles ?? DEFAULT_ROLES;
    const entry = {
      userId,
      roles,
      createdAt: Date.now(),
    };
    this.store.set(userId, entry);
    return entry;
  }

  getSession(userId) {
    const entry = this.store.get(userId);
    if (!entry) return null;
    if (Date.now() - entry.createdAt > this.ttlMs) {
      this.store.delete(userId);
      return null;
    }
    return entry;
  }

  grantRole(userId, role) {
    const entry = this.getSession(userId);
    if (!entry) {
      throw new Error(`Session not found for ${userId}`);
    }
    if (!entry.roles.includes(role)) {
      entry.roles.push(role);
    }
    return entry;
  }
}
