import crypto from "node:crypto";
import { buildBootstrapDTO } from "../contracts/bootstrap.js";
import {
  listFixedAgents,
  listAgentInvocations,
} from "../agents/fixed-agent-registry.js";
import { listAgentWorkflows } from "../agents/workflow-studio.js";
import {
  buildTrustedAccessContext,
  hasPermission,
} from "../security/access-context.js";

export class PostgresBootstrapService {
  constructor(repository, authService) {
    this.repository = repository;
    this.authService = authService;
    this.inflightLoads = new Map();
    this.inflightSerializedResponses = new Map();
  }
  async get(token) {
    const authenticated = await this.authService.authenticate(token);
    const actor = authenticated?.actor;
    if (!actor || authenticated?.session?.authenticationLevel !== "full")
      throw coded("UNAUTHORIZED", 401);
    if (actor.mustChangePassword) throw coded("PASSWORD_CHANGE_REQUIRED", 403);
    const store = { ...(await this.loadScoped(actor)) };
    store.currentUser = safeActor(actor);
    if (actor.role === "customer") {
      store.taxTasks = [];
      store.taxTaskEvents = [];
      store.taskQueueJobs = [];
      store.efficiencyEvents = [];
    }
    if (actor.role === "admin") {
      const context = buildTrustedAccessContext(
        store,
        actor,
        authenticated.session.id,
      );
      store.fixedAgents = listFixedAgents(store, context);
      store.agentWorkflows = listAgentWorkflows(store, context);
      store.agentInvocations = listAgentInvocations(store, context, 50);
    }
    return buildBootstrapDTO(store);
  }
  async getSerialized(token) {
    const key = crypto
      .createHash("sha256")
      .update(String(token || ""))
      .digest("base64url");
    let pending = this.inflightSerializedResponses.get(key);
    if (!pending) {
      pending = Promise.resolve().then(async () => JSON.stringify(await this.get(token)));
      this.inflightSerializedResponses.set(key, pending);
    }
    try {
      return await pending;
    } finally {
      if (this.inflightSerializedResponses.get(key) === pending)
        this.inflightSerializedResponses.delete(key);
    }
  }
  async loadForPermission(token, permission) {
    const authenticated = await this.authService.authenticate(token);
    const actor = authenticated?.actor;
    if (!actor || authenticated?.session?.authenticationLevel !== "full")
      throw coded("UNAUTHORIZED", 401);
    if (actor.mustChangePassword) throw coded("PASSWORD_CHANGE_REQUIRED", 403);
    if (!hasPermission({ permissions: actor.permissions || [] }, permission))
      throw coded("PERMISSION_DENIED", 403);
    return { actor, store: await this.repository.load(actor) };
  }
  async loadScoped(actor) {
    const key = JSON.stringify([
      actor.organizationId,
      actor.id,
      actor.role,
      [...(actor.roles || [])].sort(),
    ]);
    let pending = this.inflightLoads.get(key);
    if (!pending) {
      pending = Promise.resolve().then(() => this.repository.load(actor));
      this.inflightLoads.set(key, pending);
    }
    try {
      return await pending;
    } finally {
      if (this.inflightLoads.get(key) === pending) this.inflightLoads.delete(key);
    }
  }
}
function safeActor(actor) {
  const result = { ...actor };
  for (const key of [
    "passwordHash",
    "password",
    "tokenHash",
    "mfaSecretEncrypted",
    "mfaPendingSecretEncrypted",
  ])
    delete result[key];
  return result;
}
function coded(code, httpStatus) {
  const error = new Error(code);
  error.code = code;
  error.httpStatus = httpStatus;
  return error;
}
