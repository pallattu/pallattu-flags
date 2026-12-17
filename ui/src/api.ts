export interface UiProject {
  id: string;
  name: string;
  description: string;
}

export interface UiFlagDefinition {
  type: "boolean" | "string" | "number" | "object";
  state: "ENABLED" | "DISABLED";
  variants: Record<string, unknown>;
  defaultVariant: string;
  disabledVariant?: string;
  metadata?: Record<string, string | number | boolean>;
  prerequisites?: Array<{ flagKey: string; variant: string }>;
  rules?: unknown[];
}

export interface UiAuthConfig {
  ssoEnabled: boolean;
  clientId?: string;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  scopes?: string;
}

export interface UiSegment {
  conditions: Array<{ attribute: string; operator: string; value?: unknown }>;
}

export interface UiFlagsDocument {
  schemaVersion: "1.0";
  revision: string;
  updatedAt?: string;
  segments?: Record<string, UiSegment>;
  flags: Record<string, UiFlagDefinition>;
}

export interface UiEnvironment {
  id: string;
  projectId: string;
  key: string;
  name: string;
  revision: string;
  requireApproval?: boolean;
  document: UiFlagsDocument;
  updatedAt: string;
}

export interface UiApiKeyRecord {
  id: string;
  environmentId: string;
  name: string;
  type: "server" | "client";
  prefix: string;
  createdAt: string;
  revokedAt: string | null;
  secret?: string;
}

export interface UiAuditEntry {
  id: number;
  environmentId: string | null;
  actor: string;
  action: string;
  target: string;
  details: Record<string, unknown>;
  prevHash?: string;
  entryHash?: string;
  createdAt: string;
}

export interface UiAuditVerification {
  valid: boolean;
  checked: number;
  brokenAtId?: number;
}

export interface UiWebhookRecord {
  id: string;
  environmentId: string;
  name: string;
  url: string;
  events: string[];
  enabled: boolean;
  hasSecret: boolean;
  createdAt: string;
  secret?: string;
}

export interface UiWebhookDelivery {
  id: number;
  webhookId: string;
  event: string;
  statusCode: number | null;
  success: boolean;
  attempt: number;
  error: string | null;
  createdAt: string;
}

export interface UiScheduledChange {
  id: string;
  environmentId: string;
  title: string;
  executeAt: string;
  status: "pending" | "executed" | "cancelled" | "failed";
  createdBy: string;
  createdAt: string;
  executedAt: string | null;
  error: string | null;
}

export interface UiEvaluationResult {
  flagKey: string;
  value: unknown;
  variant?: string;
  reason: string;
}

export interface UiRevisionRecord {
  id: number;
  environmentId: string;
  revision: string;
  actor: string;
  createdAt: string;
}

export interface UiChangeRequestRecord {
  id: string;
  environmentId: string;
  title: string;
  status: "open" | "approved" | "rejected";
  createdBy: string;
  reviewedBy: string | null;
  createdAt: string;
  diff: {
    addedFlags: string[];
    removedFlags: string[];
    modifiedFlags: string[];
    addedSegments: string[];
    removedSegments: string[];
    modifiedSegments: string[];
  };
}

export interface UiTelemetrySummary {
  flagKey: string;
  totalEvaluations: number;
  variants: Record<string, number>;
  lastEvaluatedAt: string | null;
  stale: boolean;
}

export class AdminApiClient {
  private readonly baseUrl: string;
  private adminToken = "";
  private readonly fetchFn: typeof globalThis.fetch;

  constructor(baseUrl = "", fetchFn: typeof globalThis.fetch = globalThis.fetch.bind(globalThis)) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.fetchFn = fetchFn;
  }

  setToken(token: string): void {
    this.adminToken = token.trim();
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    if (init.body) {
      headers["Content-Type"] = "application/json";
    }
    if (this.adminToken) {
      headers.Authorization = `Bearer ${this.adminToken}`;
    }

    const res = await this.fetchFn(`${this.baseUrl}${path}`, {
      ...init,
      headers: { ...headers, ...(init.headers as Record<string, string> | undefined) },
    });

    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const issues = Array.isArray(data.issues)
        ? (data.issues as Array<{ path: string; message: string }>)
            .map((i) => `${i.path}: ${i.message}`)
            .join("; ")
        : "";
      const msg = String(data.error ?? `HTTP ${res.status}`);
      throw new Error(issues ? `${msg} (${issues})` : msg);
    }
    return data as T;
  }

  async getAuthConfig(): Promise<UiAuthConfig> {
    return this.request<UiAuthConfig>("/api/v1/auth/config");
  }

  async whoami(scope?: { projectId?: string; environmentId?: string }): Promise<{
    role: string;
    actor?: string;
    authMode?: string;
  }> {
    const params = new URLSearchParams();
    if (scope?.projectId) params.set("projectId", scope.projectId);
    if (scope?.environmentId) params.set("environmentId", scope.environmentId);
    const qs = params.toString();
    return this.request<{ role: string; actor?: string; authMode?: string }>(
      `/api/v1/admin/whoami${qs ? `?${qs}` : ""}`
    );
  }

  async listProjects(): Promise<UiProject[]> {
    const res = await this.request<{ projects: UiProject[] }>("/api/v1/admin/projects");
    return res.projects;
  }

  async createProject(input: {
    id?: string;
    name: string;
    description?: string;
  }): Promise<UiProject> {
    const res = await this.request<{ project: UiProject }>("/api/v1/admin/projects", {
      method: "POST",
      body: JSON.stringify(input),
    });
    return res.project;
  }

  async listEnvironments(projectId: string): Promise<UiEnvironment[]> {
    const res = await this.request<{ environments: UiEnvironment[] }>(
      `/api/v1/admin/projects/${encodeURIComponent(projectId)}/environments`
    );
    return res.environments;
  }

  async createEnvironment(
    projectId: string,
    input: { id?: string; key: string; name: string }
  ): Promise<UiEnvironment> {
    const res = await this.request<{ environment: UiEnvironment }>(
      `/api/v1/admin/projects/${encodeURIComponent(projectId)}/environments`,
      {
        method: "POST",
        body: JSON.stringify(input),
      }
    );
    return res.environment;
  }

  async getEnvironment(envId: string): Promise<UiEnvironment> {
    const res = await this.request<{ environment: UiEnvironment }>(
      `/api/v1/admin/environments/${encodeURIComponent(envId)}/document`
    );
    return res.environment;
  }

  async saveDocument(envId: string, document: UiFlagsDocument): Promise<UiEnvironment> {
    const res = await this.request<{ environment: UiEnvironment }>(
      `/api/v1/admin/environments/${encodeURIComponent(envId)}/document`,
      { method: "PUT", body: JSON.stringify(document) }
    );
    return res.environment;
  }

  async upsertFlag(
    envId: string,
    flagKey: string,
    flag: UiFlagDefinition
  ): Promise<UiEnvironment> {
    const res = await this.request<{ environment: UiEnvironment }>(
      `/api/v1/admin/environments/${encodeURIComponent(envId)}/flags/${encodeURIComponent(flagKey)}`,
      { method: "PUT", body: JSON.stringify(flag) }
    );
    return res.environment;
  }

  async deleteFlag(envId: string, flagKey: string): Promise<UiEnvironment> {
    const res = await this.request<{ environment: UiEnvironment }>(
      `/api/v1/admin/environments/${encodeURIComponent(envId)}/flags/${encodeURIComponent(flagKey)}`,
      { method: "DELETE" }
    );
    return res.environment;
  }

  async upsertSegment(
    envId: string,
    segKey: string,
    segment: UiSegment
  ): Promise<UiEnvironment> {
    const res = await this.request<{ environment: UiEnvironment }>(
      `/api/v1/admin/environments/${encodeURIComponent(envId)}/segments/${encodeURIComponent(segKey)}`,
      { method: "PUT", body: JSON.stringify(segment) }
    );
    return res.environment;
  }

  async deleteSegment(envId: string, segKey: string): Promise<UiEnvironment> {
    const res = await this.request<{ environment: UiEnvironment }>(
      `/api/v1/admin/environments/${encodeURIComponent(envId)}/segments/${encodeURIComponent(segKey)}`,
      { method: "DELETE" }
    );
    return res.environment;
  }

  async listKeys(envId: string): Promise<UiApiKeyRecord[]> {
    const res = await this.request<{ keys: UiApiKeyRecord[] }>(
      `/api/v1/admin/environments/${encodeURIComponent(envId)}/keys`
    );
    return res.keys;
  }

  async createKey(
    envId: string,
    name: string,
    type: "server" | "client"
  ): Promise<UiApiKeyRecord> {
    const res = await this.request<{ key: UiApiKeyRecord }>(
      `/api/v1/admin/environments/${encodeURIComponent(envId)}/keys`,
      { method: "POST", body: JSON.stringify({ name, type }) }
    );
    return res.key;
  }

  async revokeKey(envId: string, keyId: string): Promise<void> {
    await this.request(
      `/api/v1/admin/environments/${encodeURIComponent(envId)}/keys/${encodeURIComponent(keyId)}`,
      { method: "DELETE" }
    );
  }

  async evaluateAll(
    envId: string,
    context: Record<string, unknown>
  ): Promise<Record<string, UiEvaluationResult>> {
    const res = await this.request<{ results: Record<string, UiEvaluationResult> }>(
      `/api/v1/admin/environments/${encodeURIComponent(envId)}/evaluate`,
      { method: "POST", body: JSON.stringify({ context }) }
    );
    return res.results;
  }

  async listAudit(
    envId: string,
    filter?: { actor?: string; action?: string; target?: string }
  ): Promise<UiAuditEntry[]> {
    const params = new URLSearchParams({ environmentId: envId, limit: "50" });
    if (filter?.actor) params.set("actor", filter.actor);
    if (filter?.action) params.set("action", filter.action);
    if (filter?.target) params.set("target", filter.target);
    const res = await this.request<{ entries: UiAuditEntry[] }>(
      `/api/v1/admin/audit?${params.toString()}`
    );
    return res.entries;
  }

  async verifyAudit(): Promise<UiAuditVerification> {
    return this.request<UiAuditVerification>("/api/v1/admin/audit/verify");
  }

  async exportAuditCsv(
    envId: string,
    filter?: { actor?: string; action?: string; target?: string }
  ): Promise<string> {
    const params = new URLSearchParams({ environmentId: envId, limit: "200", format: "csv" });
    if (filter?.actor) params.set("actor", filter.actor);
    if (filter?.action) params.set("action", filter.action);
    if (filter?.target) params.set("target", filter.target);
    const headers: Record<string, string> = {};
    if (this.adminToken) {
      headers.Authorization = `Bearer ${this.adminToken}`;
    }
    const res = await this.fetchFn(`${this.baseUrl}/api/v1/admin/audit?${params.toString()}`, {
      headers,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return res.text();
  }

  async updateEnvironmentSettings(
    envId: string,
    requireApproval: boolean
  ): Promise<UiEnvironment> {
    const res = await this.request<{ environment: UiEnvironment }>(
      `/api/v1/admin/environments/${encodeURIComponent(envId)}/settings`,
      { method: "PATCH", body: JSON.stringify({ requireApproval }) }
    );
    return res.environment;
  }

  async promoteEnvironment(
    sourceEnvId: string,
    targetEnvironmentId: string,
    title?: string
  ): Promise<{ mode: "applied" | "change_request"; environment?: UiEnvironment; changeRequest?: UiChangeRequestRecord }> {
    return this.request(
      `/api/v1/admin/environments/${encodeURIComponent(sourceEnvId)}/promote`,
      { method: "POST", body: JSON.stringify({ targetEnvironmentId, title }) }
    );
  }

  async listWebhooks(envId: string): Promise<UiWebhookRecord[]> {
    const res = await this.request<{ webhooks: UiWebhookRecord[] }>(
      `/api/v1/admin/environments/${encodeURIComponent(envId)}/webhooks`
    );
    return res.webhooks;
  }

  async createWebhook(envId: string, name: string, url: string): Promise<UiWebhookRecord> {
    const res = await this.request<{ webhook: UiWebhookRecord }>(
      `/api/v1/admin/environments/${encodeURIComponent(envId)}/webhooks`,
      { method: "POST", body: JSON.stringify({ name, url }) }
    );
    return res.webhook;
  }

  async deleteWebhook(envId: string, webhookId: string): Promise<void> {
    await this.request(
      `/api/v1/admin/environments/${encodeURIComponent(envId)}/webhooks/${encodeURIComponent(webhookId)}`,
      { method: "DELETE" }
    );
  }

  async testWebhook(envId: string, webhookId: string): Promise<UiWebhookDelivery> {
    const res = await this.request<{ delivery: UiWebhookDelivery }>(
      `/api/v1/admin/environments/${encodeURIComponent(envId)}/webhooks/${encodeURIComponent(webhookId)}/test`,
      { method: "POST" }
    );
    return res.delivery;
  }

  async listSchedules(envId: string): Promise<UiScheduledChange[]> {
    const res = await this.request<{ schedules: UiScheduledChange[] }>(
      `/api/v1/admin/environments/${encodeURIComponent(envId)}/schedules`
    );
    return res.schedules;
  }

  async createSchedule(
    envId: string,
    title: string,
    executeAt: string,
    document: UiFlagsDocument
  ): Promise<UiScheduledChange> {
    const res = await this.request<{ schedule: UiScheduledChange }>(
      `/api/v1/admin/environments/${encodeURIComponent(envId)}/schedules`,
      { method: "POST", body: JSON.stringify({ title, executeAt, document }) }
    );
    return res.schedule;
  }

  async cancelSchedule(envId: string, scheduleId: string): Promise<void> {
    await this.request(
      `/api/v1/admin/environments/${encodeURIComponent(envId)}/schedules/${encodeURIComponent(scheduleId)}`,
      { method: "DELETE" }
    );
  }

  async listRevisions(envId: string): Promise<UiRevisionRecord[]> {
    const res = await this.request<{ revisions: UiRevisionRecord[] }>(
      `/api/v1/admin/environments/${encodeURIComponent(envId)}/revisions`
    );
    return res.revisions;
  }

  async rollback(envId: string, revision: string): Promise<UiEnvironment> {
    const res = await this.request<{ environment: UiEnvironment }>(
      `/api/v1/admin/environments/${encodeURIComponent(envId)}/rollback`,
      { method: "POST", body: JSON.stringify({ revision }) }
    );
    return res.environment;
  }

  async listChangeRequests(envId: string): Promise<UiChangeRequestRecord[]> {
    const res = await this.request<{ changeRequests: UiChangeRequestRecord[] }>(
      `/api/v1/admin/environments/${encodeURIComponent(envId)}/change-requests`
    );
    return res.changeRequests;
  }

  async createChangeRequest(
    envId: string,
    title: string,
    document: UiFlagsDocument
  ): Promise<UiChangeRequestRecord> {
    const res = await this.request<{ changeRequest: UiChangeRequestRecord }>(
      `/api/v1/admin/environments/${encodeURIComponent(envId)}/change-requests`,
      { method: "POST", body: JSON.stringify({ title, document }) }
    );
    return res.changeRequest;
  }

  async reviewChangeRequest(
    envId: string,
    crId: string,
    decision: "approve" | "reject"
  ): Promise<{ environment?: UiEnvironment }> {
    return this.request<{ environment?: UiEnvironment }>(
      `/api/v1/admin/environments/${encodeURIComponent(envId)}/change-requests/${encodeURIComponent(crId)}/${decision}`,
      { method: "POST" }
    );
  }

  async getTelemetry(envId: string): Promise<UiTelemetrySummary[]> {
    const res = await this.request<{ telemetry: UiTelemetrySummary[] }>(
      `/api/v1/admin/environments/${encodeURIComponent(envId)}/telemetry`
    );
    return res.telemetry;
  }
}
