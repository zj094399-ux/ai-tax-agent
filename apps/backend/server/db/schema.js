import crypto from 'node:crypto';

export const FOUNDATION_SCHEMA_VERSION = 33;

const foundationMigrationSql = `
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at TEXT NOT NULL,
    checksum TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS organizations (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT
  );

  CREATE TABLE IF NOT EXISTS enterprises (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    name TEXT NOT NULL,
    taxpayer_identifier TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    UNIQUE (organization_id, taxpayer_identifier)
  );

  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    username TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    display_name TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    UNIQUE (organization_id, username)
  );

  CREATE TABLE IF NOT EXISTS roles (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE CHECK (name IN (
      'system_admin',
      'organization_admin',
      'finance_operator',
      'enterprise_user',
      'reviewer'
    )),
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS user_roles (
    user_id TEXT NOT NULL,
    role_id TEXT NOT NULL,
    organization_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (user_id, role_id),
    FOREIGN KEY (user_id) REFERENCES users(id),
    FOREIGN KEY (role_id) REFERENCES roles(id),
    FOREIGN KEY (organization_id) REFERENCES organizations(id)
  );

  CREATE TABLE IF NOT EXISTS user_enterprise_access (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    access_level TEXT NOT NULL CHECK (access_level IN ('read', 'write', 'review', 'admin')),
    created_at TEXT NOT NULL,
    created_by TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (user_id) REFERENCES users(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (created_by) REFERENCES users(id),
    UNIQUE (organization_id, user_id, enterprise_id)
  );

  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked', 'expired')),
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    revoked_at TEXT,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (user_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS conversations (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    created_by TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'closed')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (created_by) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    created_by TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
    content TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (conversation_id) REFERENCES conversations(id),
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (created_by) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS tickets (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    conversation_id TEXT,
    created_by TEXT NOT NULL,
    type TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'resolved', 'closed', 'cancelled')),
    reason TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (conversation_id) REFERENCES conversations(id),
    FOREIGN KEY (created_by) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS ticket_events (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    ticket_id TEXT NOT NULL,
    actor_user_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    details TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    FOREIGN KEY (ticket_id) REFERENCES tickets(id),
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (actor_user_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS invoice_requests (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    created_by TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN (
      'draft', 'pending_review', 'approved', 'rejected', 'executing',
      'succeeded', 'failed', 'cancelled'
    )),
    title TEXT NOT NULL,
    taxpayer_identifier TEXT NOT NULL,
    amount_cents INTEGER NOT NULL DEFAULT 0 CHECK (amount_cents >= 0),
    email TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (created_by) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS invoice_request_items (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    invoice_request_id TEXT NOT NULL,
    item_name TEXT NOT NULL,
    quantity_milli INTEGER NOT NULL DEFAULT 1000 CHECK (quantity_milli > 0),
    amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
    created_at TEXT NOT NULL,
    FOREIGN KEY (invoice_request_id) REFERENCES invoice_requests(id),
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id)
  );

  CREATE TABLE IF NOT EXISTS approval_instances (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    business_type TEXT NOT NULL,
    business_id TEXT NOT NULL,
    current_state TEXT NOT NULL CHECK (current_state IN (
      'draft', 'pending_review', 'approved', 'rejected', 'executing',
      'succeeded', 'failed', 'cancelled'
    )),
    submitted_by TEXT NOT NULL,
    reviewed_by TEXT,
    submitted_at TEXT,
    reviewed_at TEXT,
    review_comment TEXT NOT NULL DEFAULT '',
    execution_result TEXT,
    failure_reason TEXT,
    idempotency_key TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (submitted_by) REFERENCES users(id),
    FOREIGN KEY (reviewed_by) REFERENCES users(id),
    UNIQUE (organization_id, enterprise_id, idempotency_key)
  );

  CREATE TABLE IF NOT EXISTS approval_events (
    id TEXT PRIMARY KEY,
    approval_id TEXT NOT NULL,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    from_state TEXT,
    to_state TEXT NOT NULL,
    actor_user_id TEXT NOT NULL,
    actor_role TEXT NOT NULL,
    comment TEXT NOT NULL DEFAULT '',
    details TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    FOREIGN KEY (approval_id) REFERENCES approval_instances(id),
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (actor_user_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS risk_events (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    business_type TEXT NOT NULL,
    business_id TEXT NOT NULL,
    severity TEXT NOT NULL CHECK (severity IN ('low', 'medium', 'high', 'critical')),
    summary TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (created_by) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS knowledge_documents (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT,
    created_by TEXT NOT NULL,
    name TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'ready', 'failed', 'archived')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (created_by) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS knowledge_entries (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT,
    document_id TEXT,
    title TEXT NOT NULL,
    answer TEXT NOT NULL,
    source TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (document_id) REFERENCES knowledge_documents(id),
    FOREIGN KEY (created_by) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS idempotency_records (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    business_type TEXT NOT NULL,
    business_id TEXT NOT NULL,
    result TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    UNIQUE (organization_id, enterprise_id, idempotency_key)
  );

  CREATE TABLE IF NOT EXISTS audit_logs (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT,
    actor_user_id TEXT NOT NULL,
    session_id TEXT,
    action TEXT NOT NULL,
    resource_type TEXT NOT NULL,
    resource_id TEXT,
    result TEXT NOT NULL CHECK (result IN ('success', 'denied', 'failed')),
    ip_address TEXT NOT NULL DEFAULT '',
    user_agent TEXT NOT NULL DEFAULT '',
    details TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id)
  );

  CREATE INDEX IF NOT EXISTS idx_enterprises_org_status
    ON enterprises (organization_id, status);
  CREATE INDEX IF NOT EXISTS idx_access_org_user
    ON user_enterprise_access (organization_id, user_id);
  CREATE INDEX IF NOT EXISTS idx_access_org_enterprise
    ON user_enterprise_access (organization_id, enterprise_id);
  CREATE INDEX IF NOT EXISTS idx_conversations_scope_created
    ON conversations (organization_id, enterprise_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_tickets_scope_status
    ON tickets (organization_id, enterprise_id, status);
  CREATE INDEX IF NOT EXISTS idx_invoices_scope_status
    ON invoice_requests (organization_id, enterprise_id, status);
  CREATE INDEX IF NOT EXISTS idx_approvals_scope_state
    ON approval_instances (organization_id, enterprise_id, current_state);
  CREATE INDEX IF NOT EXISTS idx_approvals_business
    ON approval_instances (organization_id, business_type, business_id);
  CREATE INDEX IF NOT EXISTS idx_approval_events_approval_created
    ON approval_events (approval_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_audit_scope_created
    ON audit_logs (organization_id, enterprise_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_audit_resource
    ON audit_logs (organization_id, resource_type, resource_id);
`;

const coreWorkflowMigrationSql = `
  ALTER TABLE audit_logs ADD COLUMN request_id TEXT NOT NULL DEFAULT '';

  CREATE TABLE IF NOT EXISTS store_metadata (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  INSERT OR IGNORE INTO store_metadata (key, value, updated_at)
  VALUES ('revision', '0', CURRENT_TIMESTAMP);

  CREATE TABLE IF NOT EXISTS rbac_roles (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    description TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS permissions (
    id TEXT PRIMARY KEY,
    code TEXT NOT NULL UNIQUE,
    description TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS rbac_user_roles (
    organization_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    role_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    created_by TEXT NOT NULL,
    PRIMARY KEY (organization_id, user_id, role_id),
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (user_id) REFERENCES users(id),
    FOREIGN KEY (role_id) REFERENCES rbac_roles(id),
    FOREIGN KEY (created_by) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS role_permissions (
    role_id TEXT NOT NULL,
    permission_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (role_id, permission_id),
    FOREIGN KEY (role_id) REFERENCES rbac_roles(id),
    FOREIGN KEY (permission_id) REFERENCES permissions(id)
  );

  CREATE TABLE IF NOT EXISTS user_profiles (
    user_id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    legacy_role TEXT NOT NULL,
    role_label TEXT NOT NULL,
    company TEXT NOT NULL DEFAULT '',
    enterprise_id TEXT,
    password_changed_at TEXT,
    metadata TEXT NOT NULL DEFAULT '{}',
    FOREIGN KEY (user_id) REFERENCES users(id),
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id)
  );

  CREATE TABLE IF NOT EXISTS enterprise_profiles (
    enterprise_id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    metadata TEXT NOT NULL DEFAULT '{}',
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (organization_id) REFERENCES organizations(id)
  );

  CREATE TABLE IF NOT EXISTS conversation_profiles (
    conversation_id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    customer_user_id TEXT NOT NULL,
    customer_snapshot TEXT NOT NULL DEFAULT '{}',
    current_intent TEXT NOT NULL DEFAULT 'idle',
    workflow_state TEXT NOT NULL DEFAULT '',
    metadata TEXT NOT NULL DEFAULT '{}',
    FOREIGN KEY (conversation_id) REFERENCES conversations(id),
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (customer_user_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS message_metadata (
    message_id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    metadata TEXT NOT NULL DEFAULT '{}',
    FOREIGN KEY (message_id) REFERENCES messages(id),
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id)
  );

  CREATE TABLE IF NOT EXISTS ticket_profiles (
    ticket_id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    customer_user_id TEXT,
    assigned_to TEXT,
    status_label TEXT NOT NULL DEFAULT '',
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    metadata TEXT NOT NULL DEFAULT '{}',
    FOREIGN KEY (ticket_id) REFERENCES tickets(id),
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (customer_user_id) REFERENCES users(id),
    FOREIGN KEY (assigned_to) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS invoice_workflows (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    conversation_id TEXT,
    customer_user_id TEXT NOT NULL,
    created_by TEXT NOT NULL,
    business_status TEXT NOT NULL DEFAULT 'draft' CHECK (business_status IN (
      'draft', 'awaiting_customer_confirmation', 'submitted', 'supplement_required',
      'under_review', 'approved', 'executing', 'completed', 'failed',
      'rejected', 'cancelled'
    )),
    title TEXT NOT NULL DEFAULT '',
    taxpayer_identifier TEXT NOT NULL DEFAULT '',
    buyer_name TEXT NOT NULL DEFAULT '',
    buyer_taxpayer_identifier TEXT NOT NULL DEFAULT '',
    seller_name TEXT NOT NULL DEFAULT '',
    seller_taxpayer_identifier TEXT NOT NULL DEFAULT '',
    email TEXT NOT NULL DEFAULT '',
    total_amount_cents INTEGER NOT NULL DEFAULT 0 CHECK (total_amount_cents >= 0),
    total_tax_cents INTEGER NOT NULL DEFAULT 0 CHECK (total_tax_cents >= 0),
    approval_id TEXT,
    idempotency_key TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    confirmed_at TEXT,
    submitted_at TEXT,
    completed_at TEXT,
    result_summary TEXT,
    failure_reason TEXT,
    metadata TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (conversation_id) REFERENCES conversations(id),
    FOREIGN KEY (customer_user_id) REFERENCES users(id),
    FOREIGN KEY (created_by) REFERENCES users(id),
    FOREIGN KEY (approval_id) REFERENCES approval_instances(id),
    UNIQUE (organization_id, enterprise_id, idempotency_key)
  );

  CREATE TABLE IF NOT EXISTS invoice_workflow_items (
    id TEXT PRIMARY KEY,
    invoice_id TEXT NOT NULL,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    item_name TEXT NOT NULL,
    specification TEXT NOT NULL DEFAULT '',
    unit TEXT NOT NULL DEFAULT '',
    quantity_milli INTEGER NOT NULL CHECK (quantity_milli > 0),
    unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents >= 0),
    amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
    tax_rate_basis_points INTEGER NOT NULL CHECK (
      tax_rate_basis_points >= 0 AND tax_rate_basis_points <= 10000
    ),
    tax_amount_cents INTEGER NOT NULL CHECK (tax_amount_cents >= 0),
    created_at TEXT NOT NULL,
    FOREIGN KEY (invoice_id) REFERENCES invoice_workflows(id),
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id)
  );

  CREATE TABLE IF NOT EXISTS approval_execution_attempts (
    id TEXT PRIMARY KEY,
    approval_id TEXT NOT NULL,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    attempt_number INTEGER NOT NULL CHECK (attempt_number > 0),
    status TEXT NOT NULL CHECK (status IN ('started', 'succeeded', 'failed', 'interrupted')),
    started_at TEXT NOT NULL,
    finished_at TEXT,
    input_summary TEXT NOT NULL DEFAULT '{}',
    output_summary TEXT,
    error_code TEXT,
    error_message TEXT,
    external_api_called INTEGER NOT NULL DEFAULT 0 CHECK (external_api_called = 0),
    executor_version TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    actor_user_id TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    FOREIGN KEY (approval_id) REFERENCES approval_instances(id),
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (actor_user_id) REFERENCES users(id),
    UNIQUE (approval_id, attempt_number),
    UNIQUE (organization_id, enterprise_id, idempotency_key, attempt_number)
  );

  CREATE TABLE IF NOT EXISTS knowledge_entry_profiles (
    knowledge_entry_id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT,
    status TEXT NOT NULL DEFAULT 'published' CHECK (
      status IN ('draft', 'pending_review', 'published', 'rejected', 'archived')
    ),
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    keywords TEXT NOT NULL DEFAULT '[]',
    confidence_basis_points INTEGER NOT NULL DEFAULT 0 CHECK (
      confidence_basis_points >= 0 AND confidence_basis_points <= 10000
    ),
    metadata TEXT NOT NULL DEFAULT '{}',
    published_by TEXT,
    published_at TEXT,
    FOREIGN KEY (knowledge_entry_id) REFERENCES knowledge_entries(id),
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (published_by) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS application_settings (
    organization_id TEXT PRIMARY KEY,
    settings TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    updated_by TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (updated_by) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS tool_calls (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT,
    conversation_id TEXT,
    name TEXT NOT NULL,
    status TEXT NOT NULL,
    payload TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (conversation_id) REFERENCES conversations(id)
  );

  CREATE TABLE IF NOT EXISTS quality_reports (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    conversation_id TEXT,
    customer_user_id TEXT,
    payload TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (conversation_id) REFERENCES conversations(id),
    FOREIGN KEY (customer_user_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS policy_update_tasks (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    status TEXT NOT NULL,
    payload TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id)
  );

  CREATE TABLE IF NOT EXISTS user_memories (
    organization_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    profile TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (organization_id, user_id),
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (user_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS pending_knowledge (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT,
    payload TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id)
  );

  CREATE INDEX IF NOT EXISTS idx_rbac_user_roles_org_user
    ON rbac_user_roles (organization_id, user_id);
  CREATE INDEX IF NOT EXISTS idx_invoice_workflows_scope_status
    ON invoice_workflows (organization_id, enterprise_id, business_status, created_at);
  CREATE INDEX IF NOT EXISTS idx_invoice_workflows_customer
    ON invoice_workflows (organization_id, enterprise_id, customer_user_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_execution_attempts_scope
    ON approval_execution_attempts (organization_id, enterprise_id, approval_id, attempt_number);
  CREATE INDEX IF NOT EXISTS idx_ticket_profiles_scope_assignee
    ON ticket_profiles (organization_id, enterprise_id, assigned_to);
  CREATE INDEX IF NOT EXISTS idx_knowledge_profiles_scope_status
    ON knowledge_entry_profiles (organization_id, enterprise_id, status);
  CREATE INDEX IF NOT EXISTS idx_tool_calls_scope_created
    ON tool_calls (organization_id, enterprise_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_quality_reports_scope_created
    ON quality_reports (organization_id, enterprise_id, created_at);
`;

const apiIntegrationMigrationSql = `
  CREATE TABLE IF NOT EXISTS declaration_workflows (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    created_by TEXT NOT NULL,
    declaration_type TEXT NOT NULL CHECK (declaration_type IN (
      'vat', 'corporate_income_tax', 'personal_income_tax',
      'social_security', 'housing_fund'
    )),
    period TEXT NOT NULL,
    business_status TEXT NOT NULL CHECK (business_status IN (
      'draft', 'pending_review', 'approved', 'executing',
      'completed', 'failed', 'rejected', 'cancelled'
    )),
    approval_id TEXT,
    idempotency_key TEXT NOT NULL,
    input_summary TEXT NOT NULL DEFAULT '{}',
    result_summary TEXT,
    failure_reason TEXT,
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (created_by) REFERENCES users(id),
    FOREIGN KEY (approval_id) REFERENCES approval_instances(id),
    UNIQUE (organization_id, enterprise_id, idempotency_key)
  );

  CREATE TABLE IF NOT EXISTS business_execution_attempts (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    approval_id TEXT,
    business_type TEXT NOT NULL,
    business_id TEXT NOT NULL,
    attempt_number INTEGER NOT NULL CHECK (attempt_number > 0),
    environment TEXT NOT NULL CHECK (environment IN ('local', 'sandbox')),
    provider TEXT NOT NULL,
    operation TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN (
      'started', 'succeeded', 'failed', 'interrupted', 'rolled_back'
    )),
    started_at TEXT NOT NULL,
    finished_at TEXT,
    input_summary TEXT NOT NULL DEFAULT '{}',
    output_summary TEXT,
    error_code TEXT,
    error_message TEXT,
    external_api_called INTEGER NOT NULL DEFAULT 0 CHECK (external_api_called IN (0, 1)),
    executor_version TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    actor_user_id TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (approval_id) REFERENCES approval_instances(id),
    FOREIGN KEY (actor_user_id) REFERENCES users(id),
    UNIQUE (business_type, business_id, attempt_number),
    UNIQUE (organization_id, enterprise_id, idempotency_key)
  );

  CREATE TABLE IF NOT EXISTS calculation_attempts (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    actor_user_id TEXT NOT NULL,
    calculator_set TEXT NOT NULL,
    rule_version TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('succeeded', 'failed', 'rolled_back')),
    input_summary TEXT NOT NULL DEFAULT '{}',
    output_summary TEXT,
    error_code TEXT,
    error_message TEXT,
    external_api_called INTEGER NOT NULL DEFAULT 0 CHECK (external_api_called IN (0, 1)),
    created_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (actor_user_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS memory_events (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    actor_user_id TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('created', 'updated', 'deleted', 'expired')),
    memory_key TEXT NOT NULL,
    before_value TEXT,
    after_value TEXT,
    session_id TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (user_id) REFERENCES users(id),
    FOREIGN KEY (actor_user_id) REFERENCES users(id)
  );

  CREATE INDEX IF NOT EXISTS idx_declarations_scope_status
    ON declaration_workflows (organization_id, enterprise_id, business_status, period);
  CREATE INDEX IF NOT EXISTS idx_business_attempts_scope
    ON business_execution_attempts (
      organization_id, enterprise_id, business_type, business_id, attempt_number
    );
  CREATE INDEX IF NOT EXISTS idx_calculation_attempts_scope
    ON calculation_attempts (organization_id, enterprise_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_memory_events_scope
    ON memory_events (organization_id, enterprise_id, user_id, created_at);
`;

const sandboxReadinessMigrationSql = `
  ALTER TABLE business_execution_attempts RENAME TO business_execution_attempts_p2;

  CREATE TABLE business_execution_attempts (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    approval_id TEXT,
    business_type TEXT NOT NULL,
    business_id TEXT NOT NULL,
    attempt_number INTEGER NOT NULL CHECK (attempt_number > 0),
    environment TEXT NOT NULL CHECK (environment IN ('local', 'sandbox')),
    mode TEXT NOT NULL CHECK (mode IN ('local_mock', 'vendor_sandbox', 'production_disabled')),
    provider TEXT NOT NULL,
    provider_request_id TEXT,
    operation TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN (
      'started', 'rolled_back', 'created', 'queued', 'approved', 'calling',
      'succeeded', 'failed', 'timed_out', 'interrupted', 'cancelled', 'unknown'
    )),
    started_at TEXT NOT NULL,
    finished_at TEXT,
    input_summary TEXT NOT NULL DEFAULT '{}',
    output_summary TEXT,
    error_code TEXT,
    error_message TEXT,
    external_api_called INTEGER NOT NULL DEFAULT 0 CHECK (external_api_called IN (0, 1)),
    executor_version TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    actor_user_id TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    reconciliation_required INTEGER NOT NULL DEFAULT 0 CHECK (reconciliation_required IN (0, 1)),
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (approval_id) REFERENCES approval_instances(id),
    FOREIGN KEY (actor_user_id) REFERENCES users(id),
    UNIQUE (business_type, business_id, attempt_number),
    UNIQUE (organization_id, enterprise_id, idempotency_key)
  );

  INSERT INTO business_execution_attempts (
    id, organization_id, enterprise_id, approval_id, business_type, business_id,
    attempt_number, environment, mode, provider, provider_request_id, operation,
    status, started_at, finished_at, input_summary, output_summary, error_code,
    error_message, external_api_called, executor_version, idempotency_key,
    actor_user_id, version, reconciliation_required
  )
  SELECT
    id, organization_id, enterprise_id, approval_id, business_type, business_id,
    attempt_number, environment, 'vendor_sandbox', provider, NULL, operation,
    status, started_at, finished_at, input_summary, output_summary, error_code,
    error_message, external_api_called, executor_version, idempotency_key,
    actor_user_id, version, 0
  FROM business_execution_attempts_p2;

  DROP TABLE business_execution_attempts_p2;

  CREATE TABLE execution_attempt_events (
    id TEXT PRIMARY KEY,
    execution_attempt_id TEXT NOT NULL,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    from_state TEXT,
    to_state TEXT NOT NULL,
    actor_user_id TEXT NOT NULL,
    external_api_called INTEGER NOT NULL DEFAULT 0 CHECK (external_api_called IN (0, 1)),
    details TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    FOREIGN KEY (execution_attempt_id) REFERENCES business_execution_attempts(id),
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (actor_user_id) REFERENCES users(id)
  );

  CREATE TABLE operational_alerts (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT,
    rule_code TEXT NOT NULL,
    severity TEXT NOT NULL CHECK (severity IN ('info', 'warning', 'critical')),
    status TEXT NOT NULL CHECK (status IN ('open', 'acknowledged', 'closed')),
    summary TEXT NOT NULL,
    occurrence_count INTEGER NOT NULL DEFAULT 1 CHECK (occurrence_count > 0),
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    acknowledged_by TEXT,
    acknowledged_at TEXT,
    closed_by TEXT,
    closed_at TEXT,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (acknowledged_by) REFERENCES users(id),
    FOREIGN KEY (closed_by) REFERENCES users(id)
  );

  CREATE TABLE operational_alert_events (
    id TEXT PRIMARY KEY,
    alert_id TEXT NOT NULL,
    organization_id TEXT NOT NULL,
    actor_user_id TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('created', 'repeated', 'acknowledged', 'closed')),
    details TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    FOREIGN KEY (alert_id) REFERENCES operational_alerts(id),
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (actor_user_id) REFERENCES users(id)
  );

  CREATE INDEX idx_business_attempts_scope
    ON business_execution_attempts (
      organization_id, enterprise_id, business_type, business_id, attempt_number
    );
  CREATE INDEX idx_business_attempts_status
    ON business_execution_attempts (organization_id, status, started_at);
  CREATE INDEX idx_execution_events_attempt
    ON execution_attempt_events (execution_attempt_id, created_at);
  CREATE INDEX idx_operational_alerts_status
    ON operational_alerts (organization_id, status, severity, last_seen_at);
  CREATE INDEX idx_operational_alert_events_alert
    ON operational_alert_events (alert_id, created_at);
`;

const vendorSandboxAdmissionMigrationSql = `
  ALTER TABLE execution_attempt_events RENAME TO execution_attempt_events_p3;
  ALTER TABLE business_execution_attempts RENAME TO business_execution_attempts_p3;

  CREATE TABLE business_execution_attempts (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    approval_id TEXT,
    business_type TEXT NOT NULL,
    business_id TEXT NOT NULL,
    attempt_number INTEGER NOT NULL CHECK (attempt_number > 0),
    environment TEXT NOT NULL CHECK (environment IN ('local', 'sandbox')),
    mode TEXT NOT NULL CHECK (mode IN ('local_mock', 'vendor_sandbox', 'production_disabled')),
    provider TEXT NOT NULL,
    provider_request_id TEXT,
    operation TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN (
      'started', 'rolled_back', 'created', 'pending_customer_confirmation',
      'submitted', 'pending_review', 'queued', 'approved', 'calling', 'succeeded',
      'failed', 'timed_out', 'interrupted', 'cancelled', 'unknown',
      'manual_reconciliation_required'
    )),
    started_at TEXT NOT NULL,
    finished_at TEXT,
    input_summary TEXT NOT NULL DEFAULT '{}',
    output_summary TEXT,
    error_code TEXT,
    error_message TEXT,
    external_api_called INTEGER NOT NULL DEFAULT 0 CHECK (external_api_called IN (0, 1)),
    executor_version TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    actor_user_id TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    reconciliation_required INTEGER NOT NULL DEFAULT 0 CHECK (reconciliation_required IN (0, 1)),
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (approval_id) REFERENCES approval_instances(id),
    FOREIGN KEY (actor_user_id) REFERENCES users(id),
    UNIQUE (business_type, business_id, attempt_number),
    UNIQUE (organization_id, enterprise_id, idempotency_key)
  );

  INSERT INTO business_execution_attempts SELECT * FROM business_execution_attempts_p3;

  CREATE TABLE execution_attempt_events (
    id TEXT PRIMARY KEY,
    execution_attempt_id TEXT NOT NULL,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    from_state TEXT,
    to_state TEXT NOT NULL,
    actor_user_id TEXT NOT NULL,
    external_api_called INTEGER NOT NULL DEFAULT 0 CHECK (external_api_called IN (0, 1)),
    details TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    FOREIGN KEY (execution_attempt_id) REFERENCES business_execution_attempts(id),
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (actor_user_id) REFERENCES users(id)
  );

  INSERT INTO execution_attempt_events SELECT * FROM execution_attempt_events_p3;
  DROP TABLE execution_attempt_events_p3;
  DROP TABLE business_execution_attempts_p3;

  CREATE TABLE vendor_callback_records (
    id TEXT PRIMARY KEY,
    provider_event_id TEXT NOT NULL,
    execution_attempt_id TEXT NOT NULL,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    provider_request_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('accepted_pending_validation', 'duplicate')),
    result_summary TEXT NOT NULL DEFAULT '{}',
    received_at TEXT NOT NULL,
    FOREIGN KEY (execution_attempt_id) REFERENCES business_execution_attempts(id),
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    UNIQUE (organization_id, provider_event_id)
  );

  CREATE TABLE vendor_callback_nonces (
    organization_id TEXT NOT NULL,
    nonce TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    PRIMARY KEY (organization_id, nonce),
    FOREIGN KEY (organization_id) REFERENCES organizations(id)
  );

  CREATE TABLE execution_reconciliation_records (
    id TEXT PRIMARY KEY,
    execution_attempt_id TEXT NOT NULL,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    outcome TEXT NOT NULL CHECK (outcome IN ('succeeded', 'failed')),
    provider_evidence_reference TEXT NOT NULL DEFAULT '',
    comment TEXT NOT NULL DEFAULT '',
    actor_user_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (execution_attempt_id) REFERENCES business_execution_attempts(id),
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (actor_user_id) REFERENCES users(id)
  );

  CREATE INDEX idx_business_attempts_scope
    ON business_execution_attempts (
      organization_id, enterprise_id, business_type, business_id, attempt_number
    );
  CREATE INDEX idx_business_attempts_status
    ON business_execution_attempts (organization_id, status, started_at);
  CREATE INDEX idx_execution_events_attempt
    ON execution_attempt_events (execution_attempt_id, created_at);
  CREATE INDEX idx_vendor_callbacks_attempt
    ON vendor_callback_records (execution_attempt_id, received_at);
  CREATE INDEX idx_vendor_callback_nonces_expiry
    ON vendor_callback_nonces (expires_at);
  CREATE INDEX idx_reconciliation_attempt
    ON execution_reconciliation_records (execution_attempt_id, created_at);
`;

const aiEnterpriseOnboardingMigrationSql = `
  ALTER TABLE enterprises ADD COLUMN credit_code TEXT NOT NULL DEFAULT '';
  ALTER TABLE enterprises ADD COLUMN enterprise_type TEXT NOT NULL DEFAULT '';
  ALTER TABLE enterprises ADD COLUMN industry TEXT NOT NULL DEFAULT '';
  ALTER TABLE enterprises ADD COLUMN has_agent INTEGER NOT NULL DEFAULT 0
    CHECK (has_agent IN (0, 1));
  ALTER TABLE enterprises ADD COLUMN onboarding_status TEXT NOT NULL DEFAULT 'CONFIRMED'
    CHECK (onboarding_status IN (
      'INIT', 'ASK_COMPANY', 'ASK_PROFILE', 'GENERATE_PROFILE',
      'CREATE_TASKS', 'WAIT_OPERATOR', 'CONFIRMED'
    ));
  ALTER TABLE enterprises ADD COLUMN tax_config TEXT NOT NULL DEFAULT '{}';
  ALTER TABLE enterprises ADD COLUMN profile_generated_at TEXT;

  CREATE TABLE tax_tasks (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('invoice', 'tax', 'risk')),
    title TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'done')),
    status_label TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL,
    source_message TEXT NOT NULL DEFAULT '',
    created_by TEXT NOT NULL,
    reviewed_by TEXT,
    reviewed_at TEXT,
    idempotency_key TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (created_by) REFERENCES users(id),
    FOREIGN KEY (reviewed_by) REFERENCES users(id),
    UNIQUE (organization_id, enterprise_id, idempotency_key)
  );

  CREATE TABLE tax_task_events (
    id TEXT PRIMARY KEY,
    tax_task_id TEXT NOT NULL,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    actor_user_id TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('created', 'updated', 'confirmed')),
    before_value TEXT,
    after_value TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    FOREIGN KEY (tax_task_id) REFERENCES tax_tasks(id),
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (actor_user_id) REFERENCES users(id)
  );

  CREATE TABLE enterprise_onboarding_events (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    actor_user_id TEXT NOT NULL,
    from_state TEXT NOT NULL,
    to_state TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (actor_user_id) REFERENCES users(id)
  );

  CREATE TABLE domain_events (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    actor_user_id TEXT NOT NULL,
    payload TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (actor_user_id) REFERENCES users(id)
  );

  CREATE INDEX idx_tax_tasks_scope_status
    ON tax_tasks (organization_id, enterprise_id, status, created_at);
  CREATE INDEX idx_tax_task_events_task
    ON tax_task_events (tax_task_id, created_at);
  CREATE INDEX idx_onboarding_events_scope
    ON enterprise_onboarding_events (organization_id, enterprise_id, created_at);
  CREATE INDEX idx_domain_events_scope_type
    ON domain_events (organization_id, enterprise_id, type, created_at);
`;

const enterpriseResultCenterMigrationSql = `
  CREATE TABLE business_objects (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('invoice', 'tax_filing', 'risk', 'bookkeeping')),
    status TEXT NOT NULL CHECK (status IN (
      'generated', 'reviewing', 'approved', 'rejected', 'completed'
    )),
    source_task_id TEXT NOT NULL,
    payload_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (source_task_id) REFERENCES tax_tasks(id),
    UNIQUE (organization_id, enterprise_id, source_task_id)
  );

  CREATE TABLE business_object_events (
    id TEXT PRIMARY KEY,
    business_object_id TEXT NOT NULL,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    actor_user_id TEXT NOT NULL,
    action TEXT NOT NULL,
    from_status TEXT,
    to_status TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    FOREIGN KEY (business_object_id) REFERENCES business_objects(id),
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (actor_user_id) REFERENCES users(id)
  );

  CREATE INDEX idx_business_objects_scope_status
    ON business_objects (organization_id, enterprise_id, status, updated_at);
  CREATE INDEX idx_business_objects_scope_type
    ON business_objects (organization_id, enterprise_id, type, updated_at);
  CREATE INDEX idx_business_object_events_object
    ON business_object_events (business_object_id, created_at);

  INSERT INTO business_objects (
    id, organization_id, enterprise_id, type, status, source_task_id,
    payload_json, created_at, updated_at
  )
  SELECT
    'business_object_' || id,
    organization_id,
    enterprise_id,
    CASE
      WHEN type = 'tax' AND (title LIKE '%做账%' OR summary LIKE '%做账%') THEN 'bookkeeping'
      WHEN type = 'tax' THEN 'tax_filing'
      ELSE type
    END,
    CASE
      WHEN status = 'processing' THEN 'reviewing'
      WHEN status = 'done' AND source = 'enterprise_onboarding' THEN 'completed'
      WHEN status = 'done' THEN 'approved'
      ELSE 'generated'
    END,
    id,
    json_object(
      'title', title,
      'summary', summary,
      'source', source,
      'sourceMessage', source_message,
      'taskStatus', status,
      'taskStatusLabel', status_label,
      'reviewedBy', reviewed_by,
      'reviewedAt', reviewed_at
    ),
    created_at,
    updated_at
  FROM tax_tasks;

  INSERT INTO business_object_events (
    id, business_object_id, organization_id, enterprise_id, actor_user_id,
    action, from_status, to_status, note, created_at
  )
  SELECT
    'business_object_event_' || id,
    'business_object_' || id,
    organization_id,
    enterprise_id,
    COALESCE(reviewed_by, created_by),
    CASE WHEN status = 'done' THEN 'operator_confirmed' ELSE 'generated' END,
    NULL,
    CASE
      WHEN status = 'processing' THEN 'reviewing'
      WHEN status = 'done' AND source = 'enterprise_onboarding' THEN 'completed'
      WHEN status = 'done' THEN 'approved'
      ELSE 'generated'
    END,
    CASE
      WHEN status = 'done' AND source = 'enterprise_onboarding'
        THEN '企业初始化结果已由财税运营中心确认完成。'
      WHEN status = 'done' THEN '财税运营中心已完成审核，等待后续受控执行。'
      ELSE 'AI 已生成业务结果并同步至财税运营中心。'
    END,
    updated_at
  FROM tax_tasks;
`;

const businessInsightsAndAlertsMigrationSql = `
  CREATE TABLE business_insights (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    insight_key TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('trend', 'risk', 'efficiency', 'anomaly')),
    title TEXT NOT NULL,
    explanation TEXT NOT NULL,
    severity TEXT NOT NULL CHECK (severity IN ('low', 'medium', 'high')),
    suggested_actions TEXT NOT NULL DEFAULT '[]',
    related_business_objects TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    UNIQUE (organization_id, enterprise_id, insight_key)
  );

  CREATE TABLE alerts (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    rule_code TEXT NOT NULL,
    level TEXT NOT NULL CHECK (level IN ('info', 'warning', 'critical')),
    title TEXT NOT NULL,
    message TEXT NOT NULL,
    source_type TEXT NOT NULL,
    related_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open'
      CHECK (status IN ('open', 'acknowledged', 'closed')),
    handled_by TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (handled_by) REFERENCES users(id)
  );

  CREATE INDEX idx_business_insights_scope
    ON business_insights (organization_id, enterprise_id, severity, created_at);
  CREATE INDEX idx_alerts_scope_status
    ON alerts (organization_id, enterprise_id, status, level, created_at);
  CREATE UNIQUE INDEX idx_alerts_open_rule_source
    ON alerts (organization_id, enterprise_id, rule_code, related_id)
    WHERE status != 'closed';

  INSERT INTO business_insights (
    id, organization_id, enterprise_id, insight_key, type, title, explanation,
    severity, suggested_actions, related_business_objects, created_at
  )
  SELECT
    'business_insight_migrated_' || id,
    organization_id,
    enterprise_id,
    'object:' || id,
    CASE WHEN type = 'risk' THEN 'risk' ELSE 'efficiency' END,
    CASE
      WHEN type = 'invoice' THEN '开票需求已进入运营流程'
      WHEN type = 'tax_filing' THEN '申报事项已建立跟踪'
      WHEN type = 'bookkeeping' THEN '做账资料已进入整理流程'
      ELSE '检测到需要人工复核的风险事项'
    END,
    CASE
      WHEN type = 'risk'
        THEN '该结果是 AI 风险提示，不是正式财税结论，必须由财税运营人员复核。'
      ELSE '该业务结果已纳入帐灵平台跟踪，正式财税操作仍需运营人员审核。'
    END,
    CASE WHEN type = 'risk' THEN 'medium' ELSE 'low' END,
    CASE
      WHEN type = 'risk' THEN json_array('优先完成风险复核', '保存复核依据和处理记录')
      ELSE json_array('等待运营审核后再执行')
    END,
    json_array(id),
    updated_at
  FROM business_objects;
`;

const bookkeepingOcrVoucherMigrationSql = `
  CREATE TABLE bookkeeping_documents (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    conversation_id TEXT,
    attachment_id TEXT NOT NULL,
    file_name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    document_type TEXT NOT NULL CHECK (document_type IN (
      'invoice', 'bank_statement', 'receipt', 'payroll', 'contract', 'other'
    )),
    status TEXT NOT NULL CHECK (status IN (
      'uploaded', 'ocr_processing', 'ocr_succeeded', 'ocr_failed',
      'voucher_generated', 'reviewed'
    )),
    ocr_result_id TEXT,
    voucher_draft_id TEXT,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (conversation_id) REFERENCES conversations(id),
    FOREIGN KEY (created_by) REFERENCES users(id)
  );

  CREATE TABLE bookkeeping_ocr_results (
    id TEXT PRIMARY KEY,
    document_id TEXT NOT NULL,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('succeeded', 'failed', 'needs_review')),
    confidence_basis_points INTEGER NOT NULL DEFAULT 0 CHECK (
      confidence_basis_points >= 0 AND confidence_basis_points <= 10000
    ),
    extracted_fields TEXT NOT NULL DEFAULT '{}',
    line_items TEXT NOT NULL DEFAULT '[]',
    error_code TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY (document_id) REFERENCES bookkeeping_documents(id),
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id)
  );

  CREATE TABLE voucher_drafts (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    document_id TEXT NOT NULL,
    ocr_result_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN (
      'draft', 'pending_review', 'approved', 'rejected'
    )),
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    debit_account TEXT NOT NULL,
    credit_account TEXT NOT NULL,
    amount_cents INTEGER NOT NULL DEFAULT 0 CHECK (amount_cents >= 0),
    tax_amount_cents INTEGER NOT NULL DEFAULT 0 CHECK (tax_amount_cents >= 0),
    currency TEXT NOT NULL DEFAULT 'CNY',
    occurred_at TEXT,
    reviewed_by TEXT,
    reviewed_at TEXT,
    review_comment TEXT NOT NULL DEFAULT '',
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (document_id) REFERENCES bookkeeping_documents(id),
    FOREIGN KEY (ocr_result_id) REFERENCES bookkeeping_ocr_results(id),
    FOREIGN KEY (created_by) REFERENCES users(id),
    FOREIGN KEY (reviewed_by) REFERENCES users(id)
  );

  CREATE TABLE voucher_draft_events (
    id TEXT PRIMARY KEY,
    voucher_draft_id TEXT NOT NULL,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    actor_user_id TEXT NOT NULL,
    action TEXT NOT NULL,
    before_value TEXT,
    after_value TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    FOREIGN KEY (voucher_draft_id) REFERENCES voucher_drafts(id),
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (actor_user_id) REFERENCES users(id)
  );

  CREATE INDEX idx_bookkeeping_documents_scope_status
    ON bookkeeping_documents (organization_id, enterprise_id, status, created_at);
  CREATE INDEX idx_bookkeeping_ocr_document
    ON bookkeeping_ocr_results (organization_id, enterprise_id, document_id, created_at);
  CREATE INDEX idx_voucher_drafts_scope_status
    ON voucher_drafts (organization_id, enterprise_id, status, created_at);
  CREATE INDEX idx_voucher_events_draft
    ON voucher_draft_events (voucher_draft_id, created_at);
`;

// P9:知识库分类(category)与可见范围(scope)。
// scope 取值 global / tenant / enterprise,在应用层校验;此处只给 NOT NULL 默认值,
// 兼容 SQLite ADD COLUMN 限制,旧数据默认归为 tenant 私有、空分类。
const knowledgeCategoryScopeMigrationSql = `
  ALTER TABLE knowledge_entry_profiles ADD COLUMN category TEXT NOT NULL DEFAULT '';
  ALTER TABLE knowledge_entry_profiles ADD COLUMN scope TEXT NOT NULL DEFAULT 'tenant';
  CREATE INDEX idx_knowledge_entry_scope_category
    ON knowledge_entry_profiles (organization_id, scope, category);
`;

const taxTaskFlexibleIntentMigrationSql = `
  DROP INDEX IF EXISTS idx_tax_tasks_scope_status;

  CREATE TABLE tax_tasks_v11 (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    type TEXT NOT NULL,
    title TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    status_label TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL,
    source_message TEXT NOT NULL DEFAULT '',
    created_by TEXT NOT NULL,
    reviewed_by TEXT,
    reviewed_at TEXT,
    idempotency_key TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (created_by) REFERENCES users(id),
    FOREIGN KEY (reviewed_by) REFERENCES users(id),
    UNIQUE (organization_id, enterprise_id, idempotency_key)
  );

  INSERT INTO tax_tasks_v11 (
    id, organization_id, enterprise_id, type, title, summary, status,
    status_label, source, source_message, created_by, reviewed_by,
    reviewed_at, idempotency_key, version, created_at, updated_at
  )
  SELECT
    id, organization_id, enterprise_id, type, title, summary, status,
    status_label, source, source_message, created_by, reviewed_by,
    reviewed_at, idempotency_key, version, created_at, updated_at
  FROM tax_tasks;

  DROP TABLE tax_tasks;
  ALTER TABLE tax_tasks_v11 RENAME TO tax_tasks;

  CREATE INDEX idx_tax_tasks_scope_status
    ON tax_tasks (organization_id, enterprise_id, status, created_at);
`;

const efficiencyEventsMigrationSql = `
  CREATE TABLE efficiency_events (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    enterprise_id TEXT,
    event_type TEXT NOT NULL CHECK (event_type IN ('task_duration', 'ai_cost', 'customer_service')),
    task_id TEXT,
    session_id TEXT,
    source TEXT NOT NULL DEFAULT '',
    duration_ms INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
    human_involved INTEGER NOT NULL DEFAULT 0 CHECK (human_involved IN (0, 1)),
    resolved_by_ai INTEGER NOT NULL DEFAULT 0 CHECK (resolved_by_ai IN (0, 1)),
    handoff INTEGER NOT NULL DEFAULT 0 CHECK (handoff IN (0, 1)),
    ai_provider TEXT NOT NULL DEFAULT '',
    ai_model TEXT NOT NULL DEFAULT '',
    prompt_tokens INTEGER NOT NULL DEFAULT 0 CHECK (prompt_tokens >= 0),
    completion_tokens INTEGER NOT NULL DEFAULT 0 CHECK (completion_tokens >= 0),
    total_tokens INTEGER NOT NULL DEFAULT 0 CHECK (total_tokens >= 0),
    estimated_cost_cents INTEGER NOT NULL DEFAULT 0 CHECK (estimated_cost_cents >= 0),
    estimated_manual_minutes_saved INTEGER NOT NULL DEFAULT 0 CHECK (estimated_manual_minutes_saved >= 0),
    payload_json TEXT NOT NULL DEFAULT '{}',
    occurred_at TEXT NOT NULL,
    FOREIGN KEY (tenant_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id)
  );

  CREATE INDEX idx_efficiency_events_tenant_time
    ON efficiency_events (tenant_id, occurred_at);
  CREATE INDEX idx_efficiency_events_tenant_enterprise
    ON efficiency_events (tenant_id, enterprise_id, occurred_at);
  CREATE INDEX idx_efficiency_events_type
    ON efficiency_events (tenant_id, event_type, occurred_at);
`;

const taskOsQueueMigrationSql = `
  CREATE TABLE task_queue_jobs (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT,
    task_id TEXT,
    job_type TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
    attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    max_attempts INTEGER NOT NULL DEFAULT 3 CHECK (max_attempts > 0),
    next_run_at TEXT NOT NULL,
    locked_at TEXT,
    last_error TEXT NOT NULL DEFAULT '',
    payload_json TEXT NOT NULL DEFAULT '{}',
    result_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (task_id) REFERENCES tax_tasks(id),
    UNIQUE (organization_id, enterprise_id, job_type, idempotency_key)
  );

  CREATE INDEX idx_task_queue_jobs_status_next
    ON task_queue_jobs (status, next_run_at);
  CREATE INDEX idx_task_queue_jobs_tenant_status
    ON task_queue_jobs (organization_id, status, next_run_at);
  CREATE INDEX idx_task_queue_jobs_task
    ON task_queue_jobs (task_id, created_at);
`;

const platformBackendMigrationSql = `
  CREATE TABLE platform_plans (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    target TEXT NOT NULL DEFAULT '',
    enabled_agent_ids TEXT NOT NULL DEFAULT '[]',
    customer_limit INTEGER NOT NULL DEFAULT 0 CHECK (customer_limit >= 0),
    monthly_price_cents INTEGER NOT NULL DEFAULT 0 CHECK (monthly_price_cents >= 0),
    currency TEXT NOT NULL DEFAULT 'CNY',
    billing_cycle TEXT NOT NULL DEFAULT 'monthly',
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
    created_by TEXT NOT NULL DEFAULT '',
    updated_by TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE tenant_plan_bindings (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    plan_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'cancelled')),
    started_at TEXT NOT NULL,
    renewal_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    updated_by TEXT NOT NULL DEFAULT '',
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (plan_id) REFERENCES platform_plans(id),
    UNIQUE (organization_id)
  );

  CREATE TABLE tenant_branding (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    bot_name TEXT NOT NULL,
    logo_asset_ref TEXT NOT NULL DEFAULT '',
    theme_color TEXT NOT NULL DEFAULT '#2563EB',
    welcome_message TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    updated_by TEXT NOT NULL DEFAULT '',
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    UNIQUE (organization_id)
  );

  CREATE TABLE tenant_agent_configs (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    model TEXT NOT NULL DEFAULT '',
    workflow TEXT NOT NULL DEFAULT '',
    knowledge_base_ids TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    updated_by TEXT NOT NULL DEFAULT '',
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    UNIQUE (organization_id, agent_id)
  );

  CREATE TABLE platform_billing_records (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    plan_id TEXT NOT NULL DEFAULT '',
    period_month TEXT NOT NULL,
    amount_cents INTEGER NOT NULL DEFAULT 0 CHECK (amount_cents >= 0),
    currency TEXT NOT NULL DEFAULT 'CNY',
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'overdue', 'void', 'free')),
    due_date TEXT,
    paid_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    updated_by TEXT NOT NULL DEFAULT '',
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    UNIQUE (organization_id, period_month)
  );

  CREATE TABLE platform_import_jobs (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT,
    connector_id TEXT NOT NULL,
    import_type TEXT NOT NULL CHECK (import_type IN ('customers', 'opening_balances', 'accounts', 'vouchers')),
    status TEXT NOT NULL CHECK (status IN ('reserved', 'queued', 'processing', 'completed', 'failed', 'cancelled')),
    source TEXT NOT NULL DEFAULT '',
    payload_summary TEXT NOT NULL DEFAULT '{}',
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (created_by) REFERENCES users(id)
  );

  CREATE INDEX idx_tenant_plan_bindings_plan
    ON tenant_plan_bindings (plan_id, status);
  CREATE INDEX idx_tenant_agent_configs_scope
    ON tenant_agent_configs (organization_id, agent_id);
  CREATE INDEX idx_platform_billing_period
    ON platform_billing_records (period_month, status);
  CREATE INDEX idx_platform_import_jobs_scope
    ON platform_import_jobs (organization_id, status, created_at);
`;

const bookkeepingPeriodClosingMigrationSql = `
  CREATE TABLE bookkeeping_period_closings (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    period TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('closed', 'reopened')),
    checks_json TEXT NOT NULL DEFAULT '[]',
    closed_by TEXT NOT NULL,
    closed_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (closed_by) REFERENCES users(id),
    UNIQUE (organization_id, enterprise_id, period)
  );

  CREATE INDEX idx_bookkeeping_period_closings_scope
    ON bookkeeping_period_closings (organization_id, enterprise_id, period, status);
`;

const platformControlCoreMigrationSql = `
  ALTER TABLE platform_plans
    ADD COLUMN ai_call_quota_monthly INTEGER NOT NULL DEFAULT 0 CHECK (ai_call_quota_monthly >= 0);

  ALTER TABLE tenant_agent_configs
    ADD COLUMN knowledge_base_reindex_required INTEGER NOT NULL DEFAULT 0 CHECK (knowledge_base_reindex_required IN (0, 1));

  ALTER TABLE tenant_agent_configs
    ADD COLUMN knowledge_base_reindex_reason TEXT NOT NULL DEFAULT '';

  ALTER TABLE tenant_agent_configs
    ADD COLUMN knowledge_base_reindex_at TEXT;
`;

const executionEvidenceRecordsMigrationSql = `
  CREATE TABLE execution_evidence_records (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    business_type TEXT NOT NULL,
    business_id TEXT NOT NULL,
    execution_mode TEXT NOT NULL CHECK (execution_mode IN ('manual_external')),
    external_system TEXT NOT NULL DEFAULT '',
    external_task_id TEXT NOT NULL DEFAULT '',
    business_result TEXT NOT NULL CHECK (business_result IN ('draft', 'succeeded', 'failed', 'unknown')),
    legal_effect INTEGER NOT NULL DEFAULT 0 CHECK (legal_effect IN (0, 1)),
    receipt_summary TEXT NOT NULL DEFAULT '{}',
    receipt_file_refs TEXT NOT NULL DEFAULT '[]',
    operator_user_id TEXT NOT NULL,
    executed_at TEXT,
    reviewer_user_id TEXT,
    reviewed_at TEXT,
    review_status TEXT NOT NULL CHECK (review_status IN ('draft', 'uploaded', 'reviewing', 'approved', 'rejected')),
    failure_reason TEXT NOT NULL DEFAULT '',
    idempotency_key TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (task_id) REFERENCES tax_tasks(id),
    FOREIGN KEY (operator_user_id) REFERENCES users(id),
    FOREIGN KEY (reviewer_user_id) REFERENCES users(id),
    UNIQUE (organization_id, enterprise_id, idempotency_key)
  );

  CREATE INDEX idx_execution_evidence_task
    ON execution_evidence_records (organization_id, enterprise_id, task_id, created_at);
  CREATE INDEX idx_execution_evidence_status
    ON execution_evidence_records (organization_id, review_status, updated_at);
  CREATE INDEX idx_execution_evidence_external
    ON execution_evidence_records (organization_id, external_system, external_task_id);
`;

const businessObjectCustomerConfirmationMigrationSql = `
  ALTER TABLE business_object_events RENAME TO business_object_events_t33;
  ALTER TABLE business_objects RENAME TO business_objects_t33;

  CREATE TABLE business_objects (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('invoice', 'tax_filing', 'risk', 'bookkeeping')),
    status TEXT NOT NULL CHECK (status IN (
      'generated', 'reviewing', 'approved', 'rejected', 'completed',
      'customer_confirming', 'customer_confirmed', 'customer_disputed', 'archived'
    )),
    source_task_id TEXT NOT NULL,
    payload_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (source_task_id) REFERENCES tax_tasks(id),
    UNIQUE (organization_id, enterprise_id, source_task_id)
  );

  INSERT INTO business_objects (
    id, organization_id, enterprise_id, type, status, source_task_id,
    payload_json, created_at, updated_at
  )
  SELECT
    id, organization_id, enterprise_id, type, status, source_task_id,
    payload_json, created_at, updated_at
  FROM business_objects_t33;

  CREATE TABLE business_object_events (
    id TEXT PRIMARY KEY,
    business_object_id TEXT NOT NULL,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    actor_user_id TEXT NOT NULL,
    action TEXT NOT NULL,
    from_status TEXT,
    to_status TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    FOREIGN KEY (business_object_id) REFERENCES business_objects(id),
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (actor_user_id) REFERENCES users(id)
  );

  INSERT INTO business_object_events (
    id, business_object_id, organization_id, enterprise_id, actor_user_id,
    action, from_status, to_status, note, created_at
  )
  SELECT
    id, business_object_id, organization_id, enterprise_id, actor_user_id,
    action, from_status, to_status, note, created_at
  FROM business_object_events_t33;

  DROP TABLE business_object_events_t33;
  DROP TABLE business_objects_t33;

  CREATE INDEX idx_business_objects_scope_status
    ON business_objects (organization_id, enterprise_id, status, updated_at);
  CREATE INDEX idx_business_objects_scope_type
    ON business_objects (organization_id, enterprise_id, type, updated_at);
  CREATE INDEX idx_business_object_events_object
    ON business_object_events (business_object_id, created_at);
`;

const businessCaseCoreMigrationSql = `
  CREATE TABLE business_cases (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT '',
    business_type TEXT NOT NULL CHECK (business_type IN ('invoice', 'tax_filing', 'bookkeeping', 'invoice_verification', 'risk')),
    status TEXT NOT NULL CHECK (status IN (
      'created', 'materials_pending', 'materials_submitted', 'accepted',
      'drafting', 'draft_ready', 'draft_reviewing', 'reviewing', 'authorized',
      'manual_executing', 'provider_executing', 'receipt_uploaded', 'receipt_reviewing',
      'receipt_approved', 'customer_confirming', 'customer_confirmed',
      'archived', 'materials_rejected', 'draft_rejected',
      'receipt_rejected', 'execution_failed', 'customer_disputed',
      'cancelled', 'manual_handoff_required'
    )),
    material_status TEXT NOT NULL DEFAULT 'not_required',
    draft_status TEXT NOT NULL DEFAULT 'not_started',
    review_status TEXT NOT NULL DEFAULT 'not_started',
    execution_mode TEXT NOT NULL DEFAULT 'manual_external' CHECK (execution_mode IN ('manual_external', 'provider_sandbox', 'provider_production')),
    execution_status TEXT NOT NULL DEFAULT 'not_started',
    customer_confirmation_status TEXT NOT NULL DEFAULT 'not_started',
    current_owner_user_id TEXT,
    source_task_id TEXT NOT NULL,
    business_object_id TEXT,
    idempotency_key TEXT NOT NULL,
    payload_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (source_task_id) REFERENCES tax_tasks(id),
    FOREIGN KEY (business_object_id) REFERENCES business_objects(id),
    FOREIGN KEY (current_owner_user_id) REFERENCES users(id),
    UNIQUE (organization_id, enterprise_id, source_task_id),
    UNIQUE (organization_id, enterprise_id, idempotency_key)
  );

  CREATE TABLE business_case_events (
    id TEXT PRIMARY KEY,
    business_case_id TEXT NOT NULL,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    actor_user_id TEXT NOT NULL,
    action TEXT NOT NULL,
    from_status TEXT,
    to_status TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    detail_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    FOREIGN KEY (business_case_id) REFERENCES business_cases(id),
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (actor_user_id) REFERENCES users(id)
  );

  CREATE INDEX idx_business_cases_scope_status
    ON business_cases (organization_id, enterprise_id, status, updated_at);
  CREATE INDEX idx_business_cases_source_task
    ON business_cases (organization_id, enterprise_id, source_task_id);
  CREATE INDEX idx_business_case_events_case
    ON business_case_events (business_case_id, created_at);

  INSERT INTO business_cases (
    id, organization_id, enterprise_id, source, business_type, status,
    material_status, draft_status, review_status, execution_mode,
    execution_status, customer_confirmation_status, current_owner_user_id,
    source_task_id, business_object_id, idempotency_key, payload_json,
    created_at, updated_at
  )
  SELECT
    'business_case_' || business_objects.id,
    business_objects.organization_id,
    business_objects.enterprise_id,
    COALESCE(tax_tasks.source, ''),
    business_objects.type,
    CASE
      WHEN business_objects.status = 'customer_confirmed' THEN 'customer_confirmed'
      WHEN business_objects.status = 'customer_disputed' THEN 'customer_disputed'
      WHEN business_objects.status = 'archived' THEN 'archived'
      WHEN tax_tasks.status = 'completed_with_evidence' THEN 'customer_confirming'
      WHEN tax_tasks.status = 'receipt_uploaded' THEN 'receipt_uploaded'
      WHEN tax_tasks.status = 'receipt_reviewing' THEN 'receipt_reviewing'
      WHEN tax_tasks.status = 'receipt_rejected' THEN 'receipt_rejected'
      WHEN tax_tasks.status = 'manual_execution_failed' THEN 'execution_failed'
      WHEN tax_tasks.status = 'manual_executing' THEN 'manual_executing'
      WHEN tax_tasks.status = 'approved_pending_manual_execution' THEN 'authorized'
      WHEN business_objects.status = 'reviewing' THEN 'reviewing'
      WHEN business_objects.status = 'approved' THEN 'authorized'
      WHEN business_objects.status = 'rejected' THEN 'draft_rejected'
      ELSE 'created'
    END,
    'not_required',
    CASE WHEN business_objects.status IN ('generated', 'reviewing', 'approved', 'completed', 'customer_confirming', 'customer_confirmed') THEN 'ready' ELSE 'not_started' END,
    CASE
      WHEN tax_tasks.status = 'completed_with_evidence' THEN 'approved'
      WHEN tax_tasks.status = 'receipt_rejected' THEN 'rejected'
      WHEN business_objects.status IN ('approved', 'completed', 'customer_confirming', 'customer_confirmed') THEN 'approved'
      WHEN business_objects.status = 'rejected' THEN 'rejected'
      ELSE 'not_started'
    END,
    'manual_external',
    CASE
      WHEN tax_tasks.status = 'completed_with_evidence' THEN 'receipt_approved'
      WHEN tax_tasks.status IN ('receipt_uploaded', 'receipt_reviewing') THEN 'receipt_reviewing'
      WHEN tax_tasks.status = 'receipt_rejected' THEN 'receipt_rejected'
      WHEN tax_tasks.status = 'manual_execution_failed' THEN 'failed'
      WHEN tax_tasks.status = 'manual_executing' THEN 'manual_executing'
      ELSE 'not_started'
    END,
    CASE
      WHEN business_objects.status = 'customer_confirmed' THEN 'confirmed'
      WHEN business_objects.status = 'customer_disputed' THEN 'disputed'
      WHEN business_objects.status = 'archived' THEN 'confirmed'
      WHEN tax_tasks.status = 'completed_with_evidence' THEN 'pending'
      ELSE 'not_started'
    END,
    tax_tasks.reviewed_by,
    business_objects.source_task_id,
    business_objects.id,
    'business-case:' || business_objects.source_task_id,
    business_objects.payload_json,
    business_objects.created_at,
    business_objects.updated_at
  FROM business_objects
  JOIN tax_tasks ON tax_tasks.id = business_objects.source_task_id;

  INSERT INTO business_case_events (
    id, business_case_id, organization_id, enterprise_id, actor_user_id,
    action, from_status, to_status, note, detail_json, created_at
  )
  SELECT
    'business_case_event_' || id,
    'business_case_' || business_object_id,
    organization_id,
    enterprise_id,
    actor_user_id,
    action,
    from_status,
    CASE
      WHEN to_status = 'customer_confirmed' THEN 'customer_confirmed'
      WHEN to_status = 'customer_disputed' THEN 'customer_disputed'
      WHEN to_status = 'archived' THEN 'archived'
      WHEN to_status = 'completed' THEN 'customer_confirming'
      WHEN to_status = 'approved' THEN 'authorized'
      WHEN to_status = 'reviewing' THEN 'reviewing'
      WHEN to_status = 'rejected' THEN 'draft_rejected'
      ELSE 'created'
    END,
    note,
    '{}',
    created_at
  FROM business_object_events;

  ALTER TABLE execution_evidence_records ADD COLUMN evidence_source TEXT NOT NULL DEFAULT 'manual_attestation'
    CHECK (evidence_source IN ('manual_attestation', 'provider_receipt'));
  ALTER TABLE execution_evidence_records ADD COLUMN manual_attested INTEGER NOT NULL DEFAULT 1 CHECK (manual_attested IN (0, 1));
  ALTER TABLE execution_evidence_records ADD COLUMN provider_verified INTEGER NOT NULL DEFAULT 0 CHECK (provider_verified IN (0, 1));
  ALTER TABLE execution_evidence_records ADD COLUMN provider_request_id TEXT NOT NULL DEFAULT '';
  ALTER TABLE execution_evidence_records ADD COLUMN provider_response_hash TEXT NOT NULL DEFAULT '';
  ALTER TABLE execution_evidence_records ADD COLUMN provider_callback_id TEXT NOT NULL DEFAULT '';
`;

const formalServiceRecordsMigrationSql = `
  CREATE TABLE formal_service_records (
    organization_id TEXT NOT NULL,
    collection_key TEXT NOT NULL,
    record_id TEXT NOT NULL,
    enterprise_id TEXT,
    account_book_id TEXT,
    status TEXT NOT NULL DEFAULT '',
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (organization_id, collection_key, record_id),
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id)
  );

  CREATE INDEX idx_formal_service_records_scope
    ON formal_service_records (organization_id, enterprise_id, collection_key, status, updated_at);
  CREATE INDEX idx_formal_service_records_account_book
    ON formal_service_records (organization_id, account_book_id, collection_key, updated_at);
`;

const authSecurityMigrationSql = `
  CREATE TABLE auth_login_attempts (
    key_hash TEXT PRIMARY KEY,
    failure_count INTEGER NOT NULL DEFAULT 0 CHECK (failure_count >= 0),
    started_at TEXT NOT NULL,
    locked_until TEXT,
    updated_at TEXT NOT NULL
  );

  CREATE INDEX idx_auth_login_attempts_locked_until
    ON auth_login_attempts (locked_until, updated_at);
`;

const administratorMfaMigrationSql = `
  ALTER TABLE sessions ADD COLUMN authentication_level TEXT NOT NULL DEFAULT 'full';
  ALTER TABLE sessions ADD COLUMN mfa_attempt_count INTEGER NOT NULL DEFAULT 0;
`;

const organizationOverviewIndexesMigrationSql = `
  CREATE INDEX idx_enterprises_org_updated
    ON enterprises (organization_id, updated_at DESC, id);
  CREATE INDEX idx_business_cases_scope_updated
    ON business_cases (organization_id, enterprise_id, updated_at DESC, id);
  CREATE INDEX idx_approvals_org_state_created
    ON approval_instances (organization_id, current_state, created_at DESC, id);
`;

const chatAttachmentsMigrationSql = `
  CREATE TABLE chat_attachments (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    uploaded_by TEXT NOT NULL,
    file_name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
    content_sha256 TEXT NOT NULL,
    storage_key TEXT NOT NULL,
    processing_status TEXT NOT NULL DEFAULT 'stored'
      CHECK (processing_status IN ('stored', 'processing', 'processed', 'failed')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (conversation_id) REFERENCES conversations(id),
    FOREIGN KEY (uploaded_by) REFERENCES users(id),
    UNIQUE (organization_id, enterprise_id, storage_key)
  );

  CREATE INDEX idx_chat_attachments_scope_created
    ON chat_attachments (organization_id, enterprise_id, conversation_id, created_at DESC);
`;

const imWebhookReplayGuardMigrationSql = `
  CREATE TABLE im_webhook_replay_records (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    platform TEXT NOT NULL CHECK (platform IN ('wecom', 'feishu', 'dingtalk')),
    event_id_hash TEXT NOT NULL,
    nonce_hash TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'processing'
      CHECK (status IN ('processing', 'completed', 'failed_safe', 'unknown')),
    claim_token TEXT NOT NULL,
    received_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    completed_at TEXT,
    failure_reason TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    UNIQUE (organization_id, platform, event_id_hash),
    UNIQUE (organization_id, platform, nonce_hash)
  );

  CREATE INDEX idx_im_webhook_replay_expiry
    ON im_webhook_replay_records (status, expires_at);
  CREATE INDEX idx_im_webhook_replay_tenant_status
    ON im_webhook_replay_records (organization_id, platform, status, updated_at);
`;

const taskStateV2MigrationSql = `
  ALTER TABLE tax_tasks ADD COLUMN state_model_version TEXT NOT NULL DEFAULT 'legacy'
    CHECK (state_model_version IN ('legacy', 'v2'));
  ALTER TABLE tax_tasks ADD COLUMN task_state_json TEXT NOT NULL DEFAULT '{}';
  ALTER TABLE tax_tasks ADD COLUMN state_projection_status TEXT NOT NULL DEFAULT 'legacy_unverified'
    CHECK (state_projection_status IN (
      'legacy_unverified', 'v2_active', 'comparison_mismatch', 'manual_verification_required'
    ));

  CREATE INDEX idx_tax_tasks_state_model
    ON tax_tasks (organization_id, state_model_version, state_projection_status, updated_at DESC);
`;

const t80TaskConfigurationSnapshotMigrationSql = `
  ALTER TABLE tax_tasks ADD COLUMN configuration_snapshot_json TEXT NOT NULL DEFAULT '{}';
`;

const t80WorkflowExecutionPersistenceMigrationSql = `
  ALTER TABLE tax_tasks ADD COLUMN t80_workflow_id TEXT;
  ALTER TABLE tax_tasks ADD COLUMN t80_agent_id TEXT;
  ALTER TABLE tax_tasks ADD COLUMN t80_business_period TEXT;
  ALTER TABLE tax_tasks ADD COLUMN t80_idempotency_fingerprint TEXT;
  ALTER TABLE tax_tasks ADD COLUMN t80_workflow_state_json TEXT NOT NULL DEFAULT '{}';

  CREATE UNIQUE INDEX idx_t80_workflow_execution_idempotency
    ON tax_tasks (
      organization_id,
      enterprise_id,
      t80_workflow_id,
      t80_business_period,
      idempotency_key
    )
    WHERE t80_workflow_id IS NOT NULL;
`;

const t80BusinessTypeExpansionMigrationSql = `
  ALTER TABLE business_case_events RENAME TO business_case_events_t80_business_type; /* release-safe: rename verified T80 business-type source to transactional shadow */
  ALTER TABLE business_cases RENAME TO business_cases_t80_business_type; /* release-safe: rename verified T80 business-type source to transactional shadow */
  ALTER TABLE business_object_events RENAME TO business_object_events_t80_business_type; /* release-safe: rename verified T80 business-type source to transactional shadow */
  ALTER TABLE business_objects RENAME TO business_objects_t80_business_type; /* release-safe: rename verified T80 business-type source to transactional shadow */

  CREATE TABLE business_objects (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN (
      'invoice', 'tax_filing', 'risk', 'bookkeeping', 'invoice_verification',
      'customer_acceptance', 'monthly_service', 'employee_transfer', 'customer_pause'
    )),
    status TEXT NOT NULL CHECK (status IN (
      'generated', 'reviewing', 'approved', 'rejected', 'completed',
      'customer_confirming', 'customer_confirmed', 'customer_disputed', 'archived'
    )),
    source_task_id TEXT NOT NULL,
    payload_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (source_task_id) REFERENCES tax_tasks(id),
    UNIQUE (organization_id, enterprise_id, source_task_id)
  );

  INSERT INTO business_objects (
    id, organization_id, enterprise_id, type, status, source_task_id,
    payload_json, created_at, updated_at
  )
  SELECT
    id, organization_id, enterprise_id, type, status, source_task_id,
    payload_json, created_at, updated_at
  FROM business_objects_t80_business_type;

  CREATE TABLE business_object_events (
    id TEXT PRIMARY KEY,
    business_object_id TEXT NOT NULL,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    actor_user_id TEXT NOT NULL,
    action TEXT NOT NULL,
    from_status TEXT,
    to_status TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    FOREIGN KEY (business_object_id) REFERENCES business_objects(id),
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (actor_user_id) REFERENCES users(id)
  );

  INSERT INTO business_object_events (
    id, business_object_id, organization_id, enterprise_id, actor_user_id,
    action, from_status, to_status, note, created_at
  )
  SELECT
    id, business_object_id, organization_id, enterprise_id, actor_user_id,
    action, from_status, to_status, note, created_at
  FROM business_object_events_t80_business_type;

  CREATE TABLE business_cases (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT '',
    business_type TEXT NOT NULL CHECK (business_type IN (
      'invoice', 'tax_filing', 'bookkeeping', 'invoice_verification', 'risk',
      'customer_acceptance', 'monthly_service', 'employee_transfer', 'customer_pause'
    )),
    status TEXT NOT NULL CHECK (status IN (
      'created', 'materials_pending', 'materials_submitted', 'accepted',
      'drafting', 'draft_ready', 'draft_reviewing', 'reviewing', 'authorized',
      'manual_executing', 'provider_executing', 'receipt_uploaded', 'receipt_reviewing',
      'receipt_approved', 'customer_confirming', 'customer_confirmed',
      'archived', 'materials_rejected', 'draft_rejected',
      'receipt_rejected', 'execution_failed', 'customer_disputed',
      'cancelled', 'manual_handoff_required'
    )),
    material_status TEXT NOT NULL DEFAULT 'not_required',
    draft_status TEXT NOT NULL DEFAULT 'not_started',
    review_status TEXT NOT NULL DEFAULT 'not_started',
    execution_mode TEXT NOT NULL DEFAULT 'manual_external'
      CHECK (execution_mode IN ('manual_external', 'provider_sandbox', 'provider_production')),
    execution_status TEXT NOT NULL DEFAULT 'not_started',
    customer_confirmation_status TEXT NOT NULL DEFAULT 'not_started',
    current_owner_user_id TEXT,
    source_task_id TEXT NOT NULL,
    business_object_id TEXT,
    idempotency_key TEXT NOT NULL,
    payload_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (source_task_id) REFERENCES tax_tasks(id),
    FOREIGN KEY (business_object_id) REFERENCES business_objects(id),
    FOREIGN KEY (current_owner_user_id) REFERENCES users(id),
    UNIQUE (organization_id, enterprise_id, source_task_id),
    UNIQUE (organization_id, enterprise_id, idempotency_key)
  );

  INSERT INTO business_cases (
    id, organization_id, enterprise_id, source, business_type, status,
    material_status, draft_status, review_status, execution_mode,
    execution_status, customer_confirmation_status, current_owner_user_id,
    source_task_id, business_object_id, idempotency_key, payload_json,
    created_at, updated_at
  )
  SELECT
    id, organization_id, enterprise_id, source, business_type, status,
    material_status, draft_status, review_status, execution_mode,
    execution_status, customer_confirmation_status, current_owner_user_id,
    source_task_id, business_object_id, idempotency_key, payload_json,
    created_at, updated_at
  FROM business_cases_t80_business_type;

  CREATE TABLE business_case_events (
    id TEXT PRIMARY KEY,
    business_case_id TEXT NOT NULL,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    actor_user_id TEXT NOT NULL,
    action TEXT NOT NULL,
    from_status TEXT,
    to_status TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    detail_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    FOREIGN KEY (business_case_id) REFERENCES business_cases(id),
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (enterprise_id) REFERENCES enterprises(id),
    FOREIGN KEY (actor_user_id) REFERENCES users(id)
  );

  INSERT INTO business_case_events (
    id, business_case_id, organization_id, enterprise_id, actor_user_id,
    action, from_status, to_status, note, detail_json, created_at
  )
  SELECT
    id, business_case_id, organization_id, enterprise_id, actor_user_id,
    action, from_status, to_status, note, detail_json, created_at
  FROM business_case_events_t80_business_type;

  DROP TABLE business_case_events_t80_business_type; /* release-safe: drop verified T80 business-type shadow after transactional copy */
  DROP TABLE business_cases_t80_business_type; /* release-safe: drop verified T80 business-type shadow after transactional copy */
  DROP TABLE business_object_events_t80_business_type; /* release-safe: drop verified T80 business-type shadow after transactional copy */
  DROP TABLE business_objects_t80_business_type; /* release-safe: drop verified T80 business-type shadow after transactional copy */

  CREATE INDEX idx_business_objects_scope_status
    ON business_objects (organization_id, enterprise_id, status, updated_at);
  CREATE INDEX idx_business_objects_scope_type
    ON business_objects (organization_id, enterprise_id, type, updated_at);
  CREATE INDEX idx_business_object_events_object
    ON business_object_events (business_object_id, created_at);
  CREATE INDEX idx_business_cases_scope_status
    ON business_cases (organization_id, enterprise_id, status, updated_at);
  CREATE INDEX idx_business_cases_source_task
    ON business_cases (organization_id, enterprise_id, source_task_id);
  CREATE INDEX idx_business_cases_scope_updated
    ON business_cases (organization_id, enterprise_id, updated_at DESC, id);
  CREATE INDEX idx_business_case_events_case
    ON business_case_events (business_case_id, created_at);
`;

const accountDataLifecycleV2MigrationSql = `
  CREATE TABLE account_lifecycle_requests (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    lifecycle_state TEXT NOT NULL DEFAULT 'active'
      CHECK (lifecycle_state IN ('active', 'disabled', 'pending_deletion', 'anonymized')),
    previous_state TEXT NOT NULL DEFAULT 'active',
    reason TEXT NOT NULL DEFAULT '',
    requested_by TEXT NOT NULL,
    requested_at TEXT NOT NULL,
    delete_after TEXT,
    cancelled_at TEXT,
    completed_at TEXT,
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (user_id) REFERENCES users(id),
    FOREIGN KEY (requested_by) REFERENCES users(id),
    UNIQUE (organization_id, user_id)
  );

  CREATE TABLE account_lifecycle_events (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    actor_user_id TEXT NOT NULL,
    action TEXT NOT NULL,
    from_state TEXT NOT NULL,
    to_state TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    details TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (user_id) REFERENCES users(id),
    FOREIGN KEY (actor_user_id) REFERENCES users(id)
  );

  CREATE TABLE responsibility_transfer_batches (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    source_user_id TEXT NOT NULL,
    target_user_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN (
      'pending_receiver', 'pending_review', 'approved', 'applied',
      'partially_failed', 'rejected', 'cancelled'
    )),
    risk_level TEXT NOT NULL CHECK (risk_level IN ('normal', 'high')),
    customer_count INTEGER NOT NULL DEFAULT 0 CHECK (customer_count >= 0),
    open_item_count INTEGER NOT NULL DEFAULT 0 CHECK (open_item_count >= 0),
    risk_reasons TEXT NOT NULL DEFAULT '[]',
    idempotency_key TEXT NOT NULL,
    reason TEXT NOT NULL,
    initiated_by TEXT NOT NULL,
    receiver_confirmed_by TEXT,
    reviewed_by TEXT,
    reviewed_at TEXT,
    review_comment TEXT NOT NULL DEFAULT '',
    applied_at TEXT,
    reverse_of_batch_id TEXT,
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (source_user_id) REFERENCES users(id),
    FOREIGN KEY (target_user_id) REFERENCES users(id),
    FOREIGN KEY (initiated_by) REFERENCES users(id),
    UNIQUE (organization_id, idempotency_key)
  );

  CREATE TABLE responsibility_transfer_items (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    batch_id TEXT NOT NULL,
    item_type TEXT NOT NULL CHECK (item_type IN ('enterprise', 'ticket', 'business_case', 'service_exception')),
    item_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'applied', 'failed', 'skipped')),
    failure_code TEXT NOT NULL DEFAULT '',
    before_value TEXT NOT NULL DEFAULT '{}',
    after_value TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (batch_id) REFERENCES responsibility_transfer_batches(id),
    UNIQUE (organization_id, batch_id, item_type, item_id)
  );

  CREATE TABLE organization_lifecycle_requests (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL UNIQUE,
    lifecycle_state TEXT NOT NULL DEFAULT 'active'
      CHECK (lifecycle_state IN ('active', 'disabled', 'frozen', 'pending_deletion', 'deleted')),
    previous_state TEXT NOT NULL DEFAULT 'active',
    reason TEXT NOT NULL DEFAULT '',
    requested_by TEXT NOT NULL,
    requested_at TEXT NOT NULL,
    delete_after TEXT,
    cancelled_at TEXT,
    completed_at TEXT,
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id)
  );

  CREATE TABLE organization_lifecycle_events (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    actor_user_id TEXT NOT NULL,
    action TEXT NOT NULL,
    from_state TEXT NOT NULL,
    to_state TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    details TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id)
  );

  CREATE TABLE data_export_requests (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    requested_by TEXT NOT NULL,
    purpose TEXT NOT NULL,
    scope TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL CHECK (status IN (
      'pending_approval', 'generating', 'ready', 'failed', 'expired', 'cancelled'
    )),
    sensitivity TEXT NOT NULL CHECK (sensitivity IN ('standard', 'high')),
    approval_required INTEGER NOT NULL DEFAULT 0 CHECK (approval_required IN (0, 1)),
    reviewed_by TEXT,
    reviewed_at TEXT,
    review_comment TEXT NOT NULL DEFAULT '',
    failure_code TEXT NOT NULL DEFAULT '',
    expires_at TEXT,
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (requested_by) REFERENCES users(id)
  );

  CREATE TABLE data_export_artifacts (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    request_id TEXT NOT NULL UNIQUE,
    cipher_text TEXT NOT NULL,
    cipher_iv TEXT NOT NULL,
    cipher_tag TEXT NOT NULL,
    content_sha256 TEXT NOT NULL,
    byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    downloaded_at TEXT,
    destroyed_at TEXT,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (request_id) REFERENCES data_export_requests(id)
  );

  CREATE TABLE data_cleanup_jobs (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    target_type TEXT NOT NULL CHECK (target_type IN ('account', 'organization', 'export_artifact')),
    target_id TEXT NOT NULL,
    idempotency_key TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'completed', 'failed')),
    attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    item_total INTEGER NOT NULL DEFAULT 0 CHECK (item_total >= 0),
    item_completed INTEGER NOT NULL DEFAULT 0 CHECK (item_completed >= 0),
    item_failed INTEGER NOT NULL DEFAULT 0 CHECK (item_failed >= 0),
    evidence_digest TEXT NOT NULL DEFAULT '',
    failure_code TEXT NOT NULL DEFAULT '',
    started_at TEXT,
    completed_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id)
  );

  CREATE TABLE data_cleanup_items (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    item_type TEXT NOT NULL,
    item_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('completed', 'failed', 'skipped')),
    detail_code TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (job_id) REFERENCES data_cleanup_jobs(id),
    UNIQUE (organization_id, job_id, item_type, item_id)
  );

  CREATE INDEX idx_account_lifecycle_due
    ON account_lifecycle_requests (lifecycle_state, delete_after, organization_id);
  CREATE INDEX idx_account_lifecycle_events_user
    ON account_lifecycle_events (organization_id, user_id, created_at);
  CREATE INDEX idx_responsibility_transfer_status
    ON responsibility_transfer_batches (organization_id, status, created_at);
  CREATE INDEX idx_responsibility_transfer_items_status
    ON responsibility_transfer_items (organization_id, batch_id, status);
  CREATE INDEX idx_organization_lifecycle_due
    ON organization_lifecycle_requests (lifecycle_state, delete_after, organization_id);
  CREATE INDEX idx_organization_lifecycle_events
    ON organization_lifecycle_events (organization_id, created_at);
  CREATE INDEX idx_data_export_status
    ON data_export_requests (organization_id, status, created_at);
  CREATE INDEX idx_data_export_artifact_expiry
    ON data_export_artifacts (expires_at, destroyed_at);
  CREATE INDEX idx_data_cleanup_status
    ON data_cleanup_jobs (status, updated_at);
`;

const t81PackageTaskCreditsMigrationSql = `
  ALTER TABLE platform_plans
    ADD COLUMN workflow_ids TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE platform_plans
    ADD COLUMN knowledge_collection_ids TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE platform_plans
    ADD COLUMN cycle_credits INTEGER NOT NULL DEFAULT 1000 CHECK (cycle_credits > 0);
  ALTER TABLE platform_plans
    ADD COLUMN cycle_rollover INTEGER NOT NULL DEFAULT 0 CHECK (cycle_rollover IN (0, 1));
  ALTER TABLE platform_plans
    ADD COLUMN staff_limit INTEGER NOT NULL DEFAULT 0 CHECK (staff_limit >= 0);
  ALTER TABLE platform_plans
    ADD COLUMN enterprise_limit INTEGER NOT NULL DEFAULT 0 CHECK (enterprise_limit >= 0);

  ALTER TABLE tenant_plan_bindings
    ADD COLUMN billing_status TEXT NOT NULL DEFAULT 'disabled'
      CHECK (billing_status IN ('active', 'disabled'));
  ALTER TABLE tenant_plan_bindings ADD COLUMN billing_effective_at TEXT;
  ALTER TABLE tenant_plan_bindings ADD COLUMN billing_anchor_at TEXT;
  ALTER TABLE tenant_plan_bindings
    ADD COLUMN billing_time_zone TEXT NOT NULL DEFAULT 'Asia/Shanghai';

  CREATE UNIQUE INDEX uq_t81_enterprises_org_id
    ON enterprises (organization_id, id);
  CREATE UNIQUE INDEX uq_t81_users_org_id
    ON users (organization_id, id);
  CREATE UNIQUE INDEX uq_t81_tax_tasks_org_id
    ON tax_tasks (organization_id, id);
  CREATE UNIQUE INDEX uq_t81_tax_tasks_org_enterprise_id
    ON tax_tasks (organization_id, enterprise_id, id);

  CREATE TABLE tenant_credit_periods (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    plan_id TEXT NOT NULL,
    period_index INTEGER NOT NULL CHECK (period_index >= 0),
    anchor_day INTEGER NOT NULL CHECK (anchor_day >= 1 AND anchor_day <= 31),
    starts_at TEXT NOT NULL,
    ends_at TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'closed')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (plan_id) REFERENCES platform_plans(id),
    UNIQUE (organization_id, id),
    UNIQUE (organization_id, plan_id, starts_at),
    CHECK (ends_at > starts_at)
  );

  CREATE TABLE tenant_credit_batches (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    period_id TEXT,
    source TEXT NOT NULL CHECK (source IN ('cycle', 'top_up', 'reversal')),
    idempotency_key TEXT NOT NULL,
    request_fingerprint TEXT NOT NULL DEFAULT '',
    requested_expires_at TEXT,
    granted_credits INTEGER NOT NULL CHECK (granted_credits > 0),
    remaining_credits INTEGER NOT NULL CHECK (
      remaining_credits >= 0 AND remaining_credits <= granted_credits
    ),
    reserved_credits INTEGER NOT NULL DEFAULT 0 CHECK (
      reserved_credits >= 0 AND reserved_credits <= remaining_credits
    ),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'reversed')),
    reversed_credits INTEGER NOT NULL DEFAULT 0 CHECK (
      reversed_credits >= 0 AND reversed_credits <= granted_credits
    ),
    reversal_reserved_credits INTEGER NOT NULL DEFAULT 0 CHECK (
      reversal_reserved_credits >= 0 AND reversal_reserved_credits <= granted_credits
    ),
    reversal_reason TEXT NOT NULL DEFAULT '',
    reversed_at TEXT,
    reversed_by TEXT,
    effective_at TEXT NOT NULL,
    expires_at TEXT,
    reason TEXT NOT NULL DEFAULT '',
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (organization_id, period_id)
      REFERENCES tenant_credit_periods(organization_id, id),
    FOREIGN KEY (reversed_by) REFERENCES users(id),
    UNIQUE (organization_id, id),
    UNIQUE (organization_id, source, idempotency_key),
    CHECK (expires_at IS NULL OR expires_at > effective_at)
  );

  CREATE TABLE tenant_credit_user_limits (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    credit_limit INTEGER NOT NULL CHECK (credit_limit >= 0),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'released')),
    updated_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (organization_id, user_id) REFERENCES users(organization_id, id),
    FOREIGN KEY (organization_id, updated_by) REFERENCES users(organization_id, id),
    UNIQUE (organization_id, user_id)
  );

  CREATE TABLE tenant_credit_reservations (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    period_id TEXT,
    root_task_id TEXT NOT NULL,
    linked_task_id TEXT,
    actor_user_id TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    task_created_at TEXT NOT NULL,
    credits INTEGER NOT NULL DEFAULT 1 CHECK (credits = 1),
    attempt_count INTEGER NOT NULL DEFAULT 1 CHECK (attempt_count >= 1),
    status TEXT NOT NULL CHECK (
      status IN ('reserved', 'consumed', 'released_safe', 'unknown', 'reversed')
    ),
    allocations_json TEXT NOT NULL DEFAULT '[]',
    reason TEXT NOT NULL DEFAULT '',
    reversed_at TEXT,
    reversed_by TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (organization_id, enterprise_id) REFERENCES enterprises(organization_id, id),
    FOREIGN KEY (organization_id, period_id)
      REFERENCES tenant_credit_periods(organization_id, id),
    FOREIGN KEY (organization_id, enterprise_id, linked_task_id)
      REFERENCES tax_tasks(organization_id, enterprise_id, id),
    FOREIGN KEY (organization_id, actor_user_id) REFERENCES users(organization_id, id),
    FOREIGN KEY (reversed_by) REFERENCES users(id),
    UNIQUE (organization_id, id),
    UNIQUE (organization_id, root_task_id),
    UNIQUE (organization_id, idempotency_key)
  );

  CREATE TABLE tenant_credit_ledger (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT,
    period_id TEXT,
    batch_id TEXT,
    reservation_id TEXT,
    root_task_id TEXT,
    action TEXT NOT NULL CHECK (action IN (
      'cycle_granted', 'top_up_granted', 'reserved', 'consumed',
      'released_safe', 'unknown', 'reversed'
    )),
    credits INTEGER NOT NULL CHECK (credits > 0),
    actor_user_id TEXT NOT NULL,
    resource_type TEXT NOT NULL,
    resource_id TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (organization_id, enterprise_id) REFERENCES enterprises(organization_id, id),
    FOREIGN KEY (organization_id, period_id)
      REFERENCES tenant_credit_periods(organization_id, id),
    FOREIGN KEY (organization_id, batch_id)
      REFERENCES tenant_credit_batches(organization_id, id),
    FOREIGN KEY (organization_id, reservation_id)
      REFERENCES tenant_credit_reservations(organization_id, id)
  );

  CREATE TABLE external_provider_cost_records (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    capability TEXT NOT NULL,
    outcome TEXT NOT NULL,
    units INTEGER NOT NULL DEFAULT 0 CHECK (units >= 0),
    cost_micros INTEGER NOT NULL DEFAULT 0 CHECK (cost_micros >= 0),
    fallback_result TEXT NOT NULL DEFAULT '',
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (organization_id, enterprise_id) REFERENCES enterprises(organization_id, id),
    FOREIGN KEY (organization_id, enterprise_id, task_id)
      REFERENCES tax_tasks(organization_id, enterprise_id, id),
    FOREIGN KEY (organization_id, created_by) REFERENCES users(organization_id, id)
  );

  CREATE INDEX idx_tenant_credit_periods_scope
    ON tenant_credit_periods (organization_id, starts_at, ends_at);
  CREATE INDEX idx_tenant_credit_batches_fifo
    ON tenant_credit_batches (organization_id, status, expires_at, effective_at, created_at);
  CREATE INDEX idx_tenant_credit_batches_period
    ON tenant_credit_batches (organization_id, period_id, source);
  CREATE INDEX idx_tenant_credit_user_limits_scope
    ON tenant_credit_user_limits (organization_id, user_id, status);
  CREATE INDEX idx_tenant_credit_reservations_status
    ON tenant_credit_reservations (organization_id, status, updated_at);
  CREATE INDEX idx_tenant_credit_reservations_actor_period
    ON tenant_credit_reservations (organization_id, actor_user_id, period_id, status);
  CREATE INDEX idx_tenant_credit_ledger_scope
    ON tenant_credit_ledger (organization_id, created_at, id);
  CREATE INDEX idx_tenant_credit_ledger_reservation
    ON tenant_credit_ledger (organization_id, reservation_id, created_at);
  CREATE INDEX idx_external_provider_cost_scope
    ON external_provider_cost_records (organization_id, created_at, id);
  CREATE INDEX idx_external_provider_cost_task
    ON external_provider_cost_records (organization_id, enterprise_id, task_id, created_at);
`;

const t82PostgresAttachmentObjectStoreMigrationSql = `
  CREATE TABLE attachment_objects (
    organization_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    storage_key TEXT NOT NULL,
    content_type TEXT NOT NULL
      CHECK (content_type IN ('application/pdf', 'image/png', 'image/jpeg')),
    size_bytes INTEGER NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 1048576),
    content_sha256 TEXT NOT NULL
      CHECK (length(content_sha256) = 64 AND lower(content_sha256) = content_sha256),
    content_bytes BYTEA NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (organization_id, storage_key),
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (organization_id, enterprise_id)
      REFERENCES enterprises(organization_id, id)
  );

  CREATE INDEX idx_attachment_objects_enterprise_created
    ON attachment_objects (organization_id, enterprise_id, created_at DESC);
`;

const t83AgencyWecomConnectionsMigrationSql = `
  CREATE TABLE external_channel_connections (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    platform TEXT NOT NULL CHECK (platform IN ('wecom')),
    name TEXT NOT NULL,
    external_organization_id_hash TEXT NOT NULL,
    connection_mode TEXT NOT NULL CHECK (connection_mode IN ('self_built_app', 'intelligent_bot')),
    credential_ref TEXT NOT NULL,
    verified_capabilities TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'configured' CHECK (status IN (
      'configured', 'connected', 'enabled', 'paused', 'credential_expired',
      'permission_denied', 'disconnected', 'disabled'
    )),
    connected_at TEXT,
    credential_expires_at TEXT,
    disabled_at TEXT,
    last_verified_at TEXT,
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_by TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (organization_id, created_by) REFERENCES users(organization_id, id),
    FOREIGN KEY (organization_id, updated_by) REFERENCES users(organization_id, id),
    UNIQUE (platform, external_organization_id_hash),
    UNIQUE (organization_id, id)
  );

  CREATE TABLE external_channel_routes (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    connection_id TEXT NOT NULL,
    enterprise_id TEXT NOT NULL,
    customer_user_id TEXT NOT NULL,
    external_channel_type TEXT NOT NULL CHECK (external_channel_type IN ('direct_user', 'internal_group')),
    external_channel_id_hash TEXT NOT NULL,
    external_channel_id_ref TEXT NOT NULL,
    session_id TEXT,
    status TEXT NOT NULL DEFAULT 'paused' CHECK (status IN ('paused', 'active', 'archived', 'disconnected')),
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_by TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id),
    FOREIGN KEY (organization_id, connection_id) REFERENCES external_channel_connections(organization_id, id),
    FOREIGN KEY (organization_id, enterprise_id) REFERENCES enterprises(organization_id, id),
    FOREIGN KEY (organization_id, customer_user_id) REFERENCES users(organization_id, id),
    FOREIGN KEY (session_id) REFERENCES conversations(id),
    FOREIGN KEY (organization_id, created_by) REFERENCES users(organization_id, id),
    FOREIGN KEY (organization_id, updated_by) REFERENCES users(organization_id, id),
    UNIQUE (organization_id, connection_id, external_channel_type, external_channel_id_hash)
  );

  CREATE INDEX idx_external_channel_connections_scope
    ON external_channel_connections (organization_id, platform, status, updated_at DESC);
  CREATE INDEX idx_external_channel_routes_scope
    ON external_channel_routes (organization_id, enterprise_id, status, updated_at DESC);
`;

export const FOUNDATION_MIGRATIONS = Object.freeze([
  Object.freeze({
    version: 1,
    name: 'mvp1_p0_foundation',
    sql: foundationMigrationSql,
    checksum: crypto.createHash('sha256').update(foundationMigrationSql).digest('hex')
  }),
  Object.freeze({
    version: 2,
    name: 'mvp1_p1_core_workflow',
    sql: coreWorkflowMigrationSql,
    checksum: crypto.createHash('sha256').update(coreWorkflowMigrationSql).digest('hex')
  }),
  Object.freeze({
    version: 3,
    name: 'mvp1_p2_api_integration',
    sql: apiIntegrationMigrationSql,
    checksum: crypto.createHash('sha256').update(apiIntegrationMigrationSql).digest('hex')
  }),
  Object.freeze({
    version: 4,
    name: 'mvp_p3_sandbox_readiness',
    sql: sandboxReadinessMigrationSql,
    checksum: crypto.createHash('sha256').update(sandboxReadinessMigrationSql).digest('hex')
  }),
  Object.freeze({
    version: 5,
    name: 'mvp_p4_vendor_sandbox_admission',
    sql: vendorSandboxAdmissionMigrationSql,
    checksum: crypto.createHash('sha256').update(vendorSandboxAdmissionMigrationSql).digest('hex')
  }),
  Object.freeze({
    version: 6,
    name: 'mvp_p5_ai_enterprise_onboarding',
    sql: aiEnterpriseOnboardingMigrationSql,
    checksum: crypto.createHash('sha256').update(aiEnterpriseOnboardingMigrationSql).digest('hex')
  }),
  Object.freeze({
    version: 7,
    name: 'mvp_p6_enterprise_result_center',
    sql: enterpriseResultCenterMigrationSql,
    checksum: crypto.createHash('sha256').update(enterpriseResultCenterMigrationSql).digest('hex')
  }),
  Object.freeze({
    version: 8,
    name: 'mvp_p7_business_insights_and_alerts',
    sql: businessInsightsAndAlertsMigrationSql,
    checksum: crypto.createHash('sha256').update(businessInsightsAndAlertsMigrationSql).digest('hex')
  }),
  Object.freeze({
    version: 9,
    name: 'mvp_p8_bookkeeping_ocr_vouchers',
    sql: bookkeepingOcrVoucherMigrationSql,
    checksum: crypto.createHash('sha256').update(bookkeepingOcrVoucherMigrationSql).digest('hex')
  }),
  Object.freeze({
    version: 10,
    name: 'mvp_p9_knowledge_category_scope',
    sql: knowledgeCategoryScopeMigrationSql,
    checksum: crypto.createHash('sha256').update(knowledgeCategoryScopeMigrationSql).digest('hex')
  }),
  Object.freeze({
    version: 11,
    name: 't2_tax_task_flexible_intents',
    sql: taxTaskFlexibleIntentMigrationSql,
    disableForeignKeys: true,
    verifyForeignKeys: true,
    checksum: crypto.createHash('sha256').update(taxTaskFlexibleIntentMigrationSql).digest('hex')
  }),
  Object.freeze({
    version: 12,
    name: 't3_efficiency_events',
    sql: efficiencyEventsMigrationSql,
    checksum: crypto.createHash('sha256').update(efficiencyEventsMigrationSql).digest('hex')
  }),
  Object.freeze({
    version: 13,
    name: 't7_task_os_queue',
    sql: taskOsQueueMigrationSql,
    checksum: crypto.createHash('sha256').update(taskOsQueueMigrationSql).digest('hex')
  }),
  Object.freeze({
    version: 14,
    name: 't15_platform_backend',
    sql: platformBackendMigrationSql,
    checksum: crypto.createHash('sha256').update(platformBackendMigrationSql).digest('hex')
  }),
  Object.freeze({
    version: 15,
    name: 't12_bookkeeping_period_closings',
    sql: bookkeepingPeriodClosingMigrationSql,
    checksum: crypto.createHash('sha256').update(bookkeepingPeriodClosingMigrationSql).digest('hex')
  }),
  Object.freeze({
    version: 16,
    name: 't35_platform_control_core',
    sql: platformControlCoreMigrationSql,
    checksum: crypto.createHash('sha256').update(platformControlCoreMigrationSql).digest('hex')
  }),
  Object.freeze({
    version: 17,
    name: 't32_manual_execution_evidence',
    sql: executionEvidenceRecordsMigrationSql,
    checksum: crypto.createHash('sha256').update(executionEvidenceRecordsMigrationSql).digest('hex')
  }),
  Object.freeze({
    version: 18,
    name: 't33_business_case_customer_confirmation',
    sql: businessObjectCustomerConfirmationMigrationSql,
    disableForeignKeys: true,
    verifyForeignKeys: true,
    checksum: crypto.createHash('sha256').update(businessObjectCustomerConfirmationMigrationSql).digest('hex')
  }),
  Object.freeze({
    version: 19,
    name: 't33_business_case_core_and_evidence_source',
    sql: businessCaseCoreMigrationSql,
    checksum: crypto.createHash('sha256').update(businessCaseCoreMigrationSql).digest('hex')
  }),
  Object.freeze({
    version: 20,
    name: 't38_formal_service_records',
    sql: formalServiceRecordsMigrationSql,
    checksum: crypto.createHash('sha256').update(formalServiceRecordsMigrationSql).digest('hex')
  }),
  Object.freeze({
    version: 21,
    name: 't39_auth_security',
    sql: authSecurityMigrationSql,
    checksum: crypto.createHash('sha256').update(authSecurityMigrationSql).digest('hex')
  }),
  Object.freeze({
    version: 22,
    name: 't39_administrator_mfa',
    sql: administratorMfaMigrationSql,
    checksum: crypto.createHash('sha256').update(administratorMfaMigrationSql).digest('hex')
  }),
  Object.freeze({
    version: 23,
    name: 't39_organization_overview_indexes',
    sql: organizationOverviewIndexesMigrationSql,
    checksum: crypto.createHash('sha256').update(organizationOverviewIndexesMigrationSql).digest('hex')
  }),
  Object.freeze({
    version: 24,
    name: 't39_chat_attachments',
    sql: chatAttachmentsMigrationSql,
    checksum: crypto.createHash('sha256').update(chatAttachmentsMigrationSql).digest('hex')
  }),
  Object.freeze({
    version: 25,
    name: 't41_im_webhook_replay_guard',
    sql: imWebhookReplayGuardMigrationSql,
    checksum: crypto.createHash('sha256').update(imWebhookReplayGuardMigrationSql).digest('hex')
  }),
  Object.freeze({
    version: 26,
    name: 't51_multidimensional_task_state',
    sql: taskStateV2MigrationSql,
    checksum: crypto.createHash('sha256').update(taskStateV2MigrationSql).digest('hex')
  }),
  Object.freeze({
    version: 27,
    name: 't63_t66_identity_data_lifecycle_v2',
    sql: accountDataLifecycleV2MigrationSql,
    checksum: crypto.createHash('sha256').update(accountDataLifecycleV2MigrationSql).digest('hex')
  }),
  Object.freeze({
    version: 28,
    name: 't80_task_configuration_snapshot',
    sql: t80TaskConfigurationSnapshotMigrationSql,
    checksum: crypto.createHash('sha256').update(t80TaskConfigurationSnapshotMigrationSql).digest('hex')
  }),
  Object.freeze({
    version: 29,
    name: 't80_workflow_execution_persistence',
    sql: t80WorkflowExecutionPersistenceMigrationSql,
    checksum: crypto.createHash('sha256').update(t80WorkflowExecutionPersistenceMigrationSql).digest('hex')
  }),
  Object.freeze({
    version: 30,
    name: 't80_business_type_expansion',
    sql: t80BusinessTypeExpansionMigrationSql,
    disableForeignKeys: true,
    verifyForeignKeys: true,
    checksum: crypto.createHash('sha256').update(t80BusinessTypeExpansionMigrationSql).digest('hex')
  }),
  Object.freeze({
    version: 31,
    name: 't81_package_task_credits',
    sql: t81PackageTaskCreditsMigrationSql,
    checksum: crypto.createHash('sha256').update(t81PackageTaskCreditsMigrationSql).digest('hex')
  }),
  Object.freeze({
    version: 32,
    name: 't82_postgres_attachment_object_store',
    sql: t82PostgresAttachmentObjectStoreMigrationSql,
    checksum: crypto.createHash('sha256').update(t82PostgresAttachmentObjectStoreMigrationSql).digest('hex')
  }),
  Object.freeze({
    version: 33,
    name: 't83_agency_wecom_connections',
    sql: t83AgencyWecomConnectionsMigrationSql,
    checksum: crypto.createHash('sha256').update(t83AgencyWecomConnectionsMigrationSql).digest('hex')
  })
]);
