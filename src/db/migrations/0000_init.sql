CREATE SCHEMA "auth";
--> statement-breakpoint
CREATE TABLE "administrations" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"name" text NOT NULL,
	"legal_name" text,
	"address_line1" text,
	"address_line2" text,
	"postal_code" text,
	"city" text,
	"country_code" text DEFAULT 'NL' NOT NULL,
	"kvk_number" text,
	"vat_id" text,
	"iban" text,
	"email" text,
	"phone" text,
	"logo_document_id" uuid,
	"invoice_number_format" text DEFAULT '{jjjj}-{nnnn}' NOT NULL,
	"default_payment_term_days" integer DEFAULT 14 NOT NULL,
	"invoice_footer" text,
	"vat_period" text DEFAULT 'quarter' NOT NULL,
	"kor_enabled" boolean DEFAULT false NOT NULL,
	"bookkeeping_start_date" date,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "administrations_vat_period_check" CHECK ("administrations"."vat_period" = 'quarter'),
	CONSTRAINT "administrations_kor_check" CHECK ("administrations"."kor_enabled" = false),
	CONSTRAINT "administrations_payment_term_check" CHECK ("administrations"."default_payment_term_days" between 0 and 365),
	CONSTRAINT "administrations_country_check" CHECK ("administrations"."country_code" ~ '^[A-Z]{2}$')
);
--> statement-breakpoint
CREATE TABLE "audit_log" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"administration_id" uuid NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"actor_user_id" text,
	"source" text NOT NULL,
	"oauth_client_id" text,
	"action" text NOT NULL,
	"entity_type" text NOT NULL,
	"entity_id" text,
	"idempotency_key" text,
	"summary" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"request_id" text,
	CONSTRAINT "audit_log_administration_id_id_key" UNIQUE("administration_id","id"),
	CONSTRAINT "audit_log_source_check" CHECK ("audit_log"."source" in ('ui', 'mcp', 'system'))
);
--> statement-breakpoint
CREATE TABLE "idempotency_keys" (
	"administration_id" uuid NOT NULL,
	"action" text NOT NULL,
	"key" text NOT NULL,
	"request_hash" text NOT NULL,
	"response" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "idempotency_keys_administration_id_action_key_pk" PRIMARY KEY("administration_id","action","key"),
	CONSTRAINT "idempotency_keys_key_check" CHECK (length("idempotency_keys"."key") between 1 and 200)
);
--> statement-breakpoint
CREATE TABLE "journal_entries" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"administration_id" uuid NOT NULL,
	"entry_no" bigint NOT NULL,
	"date" date NOT NULL,
	"vat_date" date NOT NULL,
	"description" text NOT NULL,
	"source_type" text NOT NULL,
	"reverses_entry_id" uuid,
	"created_by_user_id" text,
	"created_via" text NOT NULL,
	"created_xact" bigint DEFAULT (pg_current_xact_id()::text)::bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "journal_entries_administration_id_id_key" UNIQUE("administration_id","id"),
	CONSTRAINT "journal_entries_administration_id_entry_no_key" UNIQUE("administration_id","entry_no"),
	CONSTRAINT "journal_entries_reverses_entry_id_key" UNIQUE("administration_id","reverses_entry_id"),
	CONSTRAINT "journal_entries_source_type_check" CHECK ("journal_entries"."source_type" in ('sales_invoice','purchase_document','bank_transaction','private_payment','manual','vat_return','year_close','opening_balance','ledger_import')),
	CONSTRAINT "journal_entries_created_via_check" CHECK ("journal_entries"."created_via" in ('ui', 'mcp', 'system')),
	CONSTRAINT "journal_entries_description_check" CHECK (length("journal_entries"."description") between 1 and 500)
);
--> statement-breakpoint
CREATE TABLE "journal_lines" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"administration_id" uuid NOT NULL,
	"entry_id" uuid NOT NULL,
	"line_no" integer NOT NULL,
	"ledger_account_id" uuid NOT NULL,
	"amount_cents" bigint NOT NULL,
	"description" text,
	"vat_code_id" uuid,
	"vat_rubric" text,
	"vat_component" text,
	CONSTRAINT "journal_lines_administration_id_id_key" UNIQUE("administration_id","id"),
	CONSTRAINT "journal_lines_entry_id_line_no_key" UNIQUE("entry_id","line_no"),
	CONSTRAINT "journal_lines_amount_check" CHECK ("journal_lines"."amount_cents" <> 0),
	CONSTRAINT "journal_lines_rubric_values_check" CHECK ("journal_lines"."vat_rubric" is null or "journal_lines"."vat_rubric" in ('1a','1b','1c','1d','1e','2a','3a','3b','3c','4a','4b','5b')),
	CONSTRAINT "journal_lines_component_values_check" CHECK ("journal_lines"."vat_component" is null or "journal_lines"."vat_component" in ('base', 'vat')),
	CONSTRAINT "journal_lines_component_rubric_check" CHECK (coalesce("journal_lines"."vat_component" is null
        or ("journal_lines"."vat_component" = 'base' and "journal_lines"."vat_rubric" <> '5b')
        or ("journal_lines"."vat_component" = 'vat' and "journal_lines"."vat_rubric" in ('1a','1b','1c','1d','2a','4a','4b','5b')), false)),
	CONSTRAINT "journal_lines_rubric_requires_component_and_code" CHECK (("journal_lines"."vat_rubric" is null and "journal_lines"."vat_component" is null) or ("journal_lines"."vat_rubric" is not null and "journal_lines"."vat_component" is not null and "journal_lines"."vat_code_id" is not null))
);
--> statement-breakpoint
CREATE TABLE "ledger_accounts" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"administration_id" uuid NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"type" text NOT NULL,
	"system_role" text,
	"default_vat_code_id" uuid,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ledger_accounts_administration_id_id_key" UNIQUE("administration_id","id"),
	CONSTRAINT "ledger_accounts_administration_id_code_key" UNIQUE("administration_id","code"),
	CONSTRAINT "ledger_accounts_administration_id_system_role_key" UNIQUE("administration_id","system_role"),
	CONSTRAINT "ledger_accounts_type_check" CHECK ("ledger_accounts"."type" in ('asset', 'liability', 'equity', 'revenue', 'expense')),
	CONSTRAINT "ledger_accounts_system_role_check" CHECK ("ledger_accounts"."system_role" is null or "ledger_accounts"."system_role" in ('debtors','creditors','vat_receivable','vat_payable','vat_settlement','equity','private_deposits','private_withdrawals','transfers','suspense','payment_differences','fx_differences','vat_rounding')),
	CONSTRAINT "ledger_accounts_code_check" CHECK ("ledger_accounts"."code" ~ '^[0-9A-Za-z.-]{1,10}$'),
	CONSTRAINT "ledger_accounts_system_role_not_archived" CHECK ("ledger_accounts"."system_role" is null or "ledger_accounts"."archived_at" is null)
);
--> statement-breakpoint
CREATE TABLE "memberships" (
	"administration_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"role" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "memberships_administration_id_user_id_pk" PRIMARY KEY("administration_id","user_id"),
	CONSTRAINT "memberships_role_check" CHECK ("memberships"."role" in ('owner', 'viewer'))
);
--> statement-breakpoint
CREATE TABLE "number_sequences" (
	"administration_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"series_key" text NOT NULL,
	"next_value" bigint NOT NULL,
	CONSTRAINT "number_sequences_administration_id_kind_series_key_pk" PRIMARY KEY("administration_id","kind","series_key"),
	CONSTRAINT "number_sequences_kind_check" CHECK ("number_sequences"."kind" in ('sales_invoice', 'journal_entry')),
	CONSTRAINT "number_sequences_next_value_check" CHECK ("number_sequences"."next_value" >= 1)
);
--> statement-breakpoint
CREATE TABLE "period_locks" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"administration_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"start_date" date NOT NULL,
	"end_date" date NOT NULL,
	"vat_return_id" uuid,
	"closed_by_user_id" text,
	"closed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "period_locks_administration_id_id_key" UNIQUE("administration_id","id"),
	CONSTRAINT "period_locks_kind_check" CHECK ("period_locks"."kind" in ('vat', 'full')),
	CONSTRAINT "period_locks_range_check" CHECK ("period_locks"."start_date" <= "period_locks"."end_date")
);
--> statement-breakpoint
CREATE TABLE "vat_codes" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"administration_id" uuid NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"direction" text NOT NULL,
	"rate_bps" integer NOT NULL,
	"mechanism" text NOT NULL,
	"base_rubric" text,
	"vat_rubric" text,
	"deduction_rubric" text,
	"period_basis" text DEFAULT 'invoice_date' NOT NULL,
	"requires_customer_vat_id" boolean DEFAULT false NOT NULL,
	"invoice_note" text,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "vat_codes_administration_id_id_key" UNIQUE("administration_id","id"),
	CONSTRAINT "vat_codes_administration_id_code_key" UNIQUE("administration_id","code"),
	CONSTRAINT "vat_codes_direction_check" CHECK ("vat_codes"."direction" in ('sales', 'purchase')),
	CONSTRAINT "vat_codes_mechanism_check" CHECK ("vat_codes"."mechanism" in ('charged', 'reverse_charge', 'none')),
	CONSTRAINT "vat_codes_rate_check" CHECK ("vat_codes"."rate_bps" between 0 and 10000),
	CONSTRAINT "vat_codes_rubric_check" CHECK (coalesce("vat_codes"."base_rubric", '1a') in ('1a','1b','1c','1d','1e','2a','3a','3b','3c','4a','4b')
        and coalesce("vat_codes"."vat_rubric", '1a') in ('1a','1b','1c','1d','2a','4a','4b')
        and coalesce("vat_codes"."deduction_rubric", '5b') = '5b'),
	CONSTRAINT "vat_codes_period_basis_check" CHECK ("vat_codes"."period_basis" in ('invoice_date', 'delivery_date')),
	CONSTRAINT "vat_codes_mapping_check" CHECK (coalesce(("vat_codes"."direction" = 'sales' and "vat_codes"."deduction_rubric" is null and "vat_codes"."mechanism" <> 'reverse_charge'
          and ("vat_codes"."base_rubric" is null or "vat_codes"."base_rubric" in ('1a','1b','1c','1d','1e','3a','3b','3c'))
          and (("vat_codes"."mechanism" = 'charged' and "vat_codes"."rate_bps" > 0 and "vat_codes"."vat_rubric" in ('1a','1b','1c','1d') and "vat_codes"."base_rubric" = "vat_codes"."vat_rubric")
               or ("vat_codes"."mechanism" = 'none' and "vat_codes"."vat_rubric" is null)))
        or ("vat_codes"."direction" = 'purchase' and (
             ("vat_codes"."mechanism" = 'charged' and "vat_codes"."rate_bps" > 0 and "vat_codes"."base_rubric" is null and "vat_codes"."vat_rubric" is null and "vat_codes"."deduction_rubric" = '5b')
          or ("vat_codes"."mechanism" = 'reverse_charge' and "vat_codes"."base_rubric" in ('2a','4a','4b') and "vat_codes"."vat_rubric" = "vat_codes"."base_rubric" and "vat_codes"."deduction_rubric" = '5b')
          or ("vat_codes"."mechanism" = 'none' and "vat_codes"."base_rubric" is null and "vat_codes"."vat_rubric" is null and "vat_codes"."deduction_rubric" is null))), false))
);
--> statement-breakpoint
CREATE TABLE "auth"."accounts" (
	"id" text PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"user_id" text NOT NULL,
	"access_token" text,
	"refresh_token" text,
	"id_token" text,
	"access_token_expires_at" timestamp,
	"refresh_token_expires_at" timestamp,
	"scope" text,
	"password" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp NOT NULL
);
--> statement-breakpoint
CREATE TABLE "auth"."jwks" (
	"id" text PRIMARY KEY NOT NULL,
	"public_key" text NOT NULL,
	"private_key" text NOT NULL,
	"created_at" timestamp NOT NULL,
	"expires_at" timestamp,
	"alg" text,
	"crv" text
);
--> statement-breakpoint
CREATE TABLE "auth"."oauth_access_tokens" (
	"id" text PRIMARY KEY NOT NULL,
	"token" text NOT NULL,
	"client_id" text NOT NULL,
	"session_id" text,
	"user_id" text,
	"reference_id" text,
	"authorization_code_id" text,
	"resources" text[],
	"requested_user_info_claims" text[],
	"refresh_id" text,
	"expires_at" timestamp NOT NULL,
	"created_at" timestamp NOT NULL,
	"revoked" timestamp,
	"confirmation" jsonb,
	"scopes" text[] NOT NULL,
	CONSTRAINT "oauth_access_tokens_token_unique" UNIQUE("token")
);
--> statement-breakpoint
CREATE TABLE "auth"."oauth_client_assertions" (
	"id" text PRIMARY KEY NOT NULL,
	"expires_at" timestamp NOT NULL
);
--> statement-breakpoint
CREATE TABLE "auth"."oauth_client_resources" (
	"id" text PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"resource_id" text NOT NULL,
	"metadata" jsonb,
	"created_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "auth"."oauth_clients" (
	"id" text PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"client_secret" text,
	"client_discovery_id" text,
	"disabled" boolean DEFAULT false,
	"skip_consent" boolean,
	"enable_end_session" boolean,
	"subject_type" text,
	"scopes" text[],
	"client_credentials_scopes" text[] DEFAULT '{}',
	"user_id" text,
	"created_at" timestamp,
	"updated_at" timestamp,
	"name" text,
	"uri" text,
	"icon" text,
	"contacts" text[],
	"tos" text,
	"policy" text,
	"software_id" text,
	"software_version" text,
	"software_statement" text,
	"redirect_uris" text[] NOT NULL,
	"post_logout_redirect_uris" text[],
	"backchannel_logout_uri" text,
	"backchannel_logout_session_required" boolean,
	"token_endpoint_auth_method" text,
	"application_type" text,
	"jwks" text,
	"jwks_uri" text,
	"grant_types" text[],
	"response_types" text[],
	"require_pkce" boolean,
	"dpop_bound_access_tokens" boolean DEFAULT false,
	"reference_id" text,
	"metadata" jsonb,
	CONSTRAINT "oauth_clients_client_id_unique" UNIQUE("client_id")
);
--> statement-breakpoint
CREATE TABLE "auth"."oauth_consents" (
	"id" text PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"user_id" text,
	"reference_id" text,
	"resources" text[],
	"requested_user_info_claims" text[],
	"scopes" text[] NOT NULL,
	"created_at" timestamp NOT NULL,
	"updated_at" timestamp NOT NULL
);
--> statement-breakpoint
CREATE TABLE "auth"."oauth_refresh_tokens" (
	"id" text PRIMARY KEY NOT NULL,
	"token" text NOT NULL,
	"client_id" text NOT NULL,
	"session_id" text,
	"user_id" text NOT NULL,
	"reference_id" text,
	"authorization_code_id" text,
	"resources" text[],
	"requested_user_info_claims" text[],
	"expires_at" timestamp NOT NULL,
	"created_at" timestamp NOT NULL,
	"revoked" timestamp,
	"rotated_at" timestamp,
	"rotation_replay_response" text,
	"rotation_replay_expires_at" timestamp,
	"auth_time" timestamp,
	"confirmation" jsonb,
	"scopes" text[] NOT NULL,
	CONSTRAINT "oauth_refresh_tokens_token_unique" UNIQUE("token")
);
--> statement-breakpoint
CREATE TABLE "auth"."oauth_resources" (
	"id" text PRIMARY KEY NOT NULL,
	"identifier" text NOT NULL,
	"name" text NOT NULL,
	"access_token_ttl" integer,
	"refresh_token_ttl" integer,
	"signing_algorithm" text,
	"signing_key_id" text,
	"allowed_scopes" text[],
	"custom_claims" jsonb,
	"dpop_bound_access_tokens_required" boolean DEFAULT false,
	"disabled" boolean DEFAULT false,
	"created_at" timestamp,
	"updated_at" timestamp,
	"policy_version" integer DEFAULT 1,
	"metadata" jsonb,
	CONSTRAINT "oauth_resources_identifier_unique" UNIQUE("identifier")
);
--> statement-breakpoint
CREATE TABLE "auth"."passkeys" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text,
	"public_key" text NOT NULL,
	"user_id" text NOT NULL,
	"credential_id" text NOT NULL,
	"counter" integer NOT NULL,
	"device_type" text NOT NULL,
	"backed_up" boolean NOT NULL,
	"transports" text,
	"created_at" timestamp,
	"aaguid" text
);
--> statement-breakpoint
CREATE TABLE "auth"."sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"expires_at" timestamp NOT NULL,
	"token" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp NOT NULL,
	"ip_address" text,
	"user_agent" text,
	"user_id" text NOT NULL,
	"active_administration_id" text,
	CONSTRAINT "sessions_token_unique" UNIQUE("token")
);
--> statement-breakpoint
CREATE TABLE "auth"."users" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"email" text NOT NULL,
	"email_verified" boolean DEFAULT false NOT NULL,
	"image" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "users_email_unique" UNIQUE("email")
);
--> statement-breakpoint
CREATE TABLE "auth"."verifications" (
	"id" text PRIMARY KEY NOT NULL,
	"identifier" text NOT NULL,
	"value" text NOT NULL,
	"expires_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_administration_id_administrations_id_fk" FOREIGN KEY ("administration_id") REFERENCES "public"."administrations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "idempotency_keys" ADD CONSTRAINT "idempotency_keys_administration_id_administrations_id_fk" FOREIGN KEY ("administration_id") REFERENCES "public"."administrations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "journal_entries" ADD CONSTRAINT "journal_entries_administration_id_administrations_id_fk" FOREIGN KEY ("administration_id") REFERENCES "public"."administrations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "journal_entries" ADD CONSTRAINT "journal_entries_reverses_fk" FOREIGN KEY ("administration_id","reverses_entry_id") REFERENCES "public"."journal_entries"("administration_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "journal_lines" ADD CONSTRAINT "journal_lines_administration_id_administrations_id_fk" FOREIGN KEY ("administration_id") REFERENCES "public"."administrations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "journal_lines" ADD CONSTRAINT "journal_lines_entry_fk" FOREIGN KEY ("administration_id","entry_id") REFERENCES "public"."journal_entries"("administration_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "journal_lines" ADD CONSTRAINT "journal_lines_ledger_account_fk" FOREIGN KEY ("administration_id","ledger_account_id") REFERENCES "public"."ledger_accounts"("administration_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "journal_lines" ADD CONSTRAINT "journal_lines_vat_code_fk" FOREIGN KEY ("administration_id","vat_code_id") REFERENCES "public"."vat_codes"("administration_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_accounts" ADD CONSTRAINT "ledger_accounts_administration_id_administrations_id_fk" FOREIGN KEY ("administration_id") REFERENCES "public"."administrations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_accounts" ADD CONSTRAINT "ledger_accounts_default_vat_code_fk" FOREIGN KEY ("administration_id","default_vat_code_id") REFERENCES "public"."vat_codes"("administration_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_administration_id_administrations_id_fk" FOREIGN KEY ("administration_id") REFERENCES "public"."administrations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "number_sequences" ADD CONSTRAINT "number_sequences_administration_id_administrations_id_fk" FOREIGN KEY ("administration_id") REFERENCES "public"."administrations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "period_locks" ADD CONSTRAINT "period_locks_administration_id_administrations_id_fk" FOREIGN KEY ("administration_id") REFERENCES "public"."administrations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vat_codes" ADD CONSTRAINT "vat_codes_administration_id_administrations_id_fk" FOREIGN KEY ("administration_id") REFERENCES "public"."administrations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth"."accounts" ADD CONSTRAINT "accounts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth"."oauth_access_tokens" ADD CONSTRAINT "oauth_access_tokens_client_id_oauth_clients_client_id_fk" FOREIGN KEY ("client_id") REFERENCES "auth"."oauth_clients"("client_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth"."oauth_access_tokens" ADD CONSTRAINT "oauth_access_tokens_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "auth"."sessions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth"."oauth_access_tokens" ADD CONSTRAINT "oauth_access_tokens_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth"."oauth_access_tokens" ADD CONSTRAINT "oauth_access_tokens_refresh_id_oauth_refresh_tokens_id_fk" FOREIGN KEY ("refresh_id") REFERENCES "auth"."oauth_refresh_tokens"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth"."oauth_client_resources" ADD CONSTRAINT "oauth_client_resources_client_id_oauth_clients_client_id_fk" FOREIGN KEY ("client_id") REFERENCES "auth"."oauth_clients"("client_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth"."oauth_client_resources" ADD CONSTRAINT "oauth_client_resources_resource_id_oauth_resources_identifier_fk" FOREIGN KEY ("resource_id") REFERENCES "auth"."oauth_resources"("identifier") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth"."oauth_clients" ADD CONSTRAINT "oauth_clients_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth"."oauth_consents" ADD CONSTRAINT "oauth_consents_client_id_oauth_clients_client_id_fk" FOREIGN KEY ("client_id") REFERENCES "auth"."oauth_clients"("client_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth"."oauth_consents" ADD CONSTRAINT "oauth_consents_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth"."oauth_refresh_tokens" ADD CONSTRAINT "oauth_refresh_tokens_client_id_oauth_clients_client_id_fk" FOREIGN KEY ("client_id") REFERENCES "auth"."oauth_clients"("client_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth"."oauth_refresh_tokens" ADD CONSTRAINT "oauth_refresh_tokens_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "auth"."sessions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth"."oauth_refresh_tokens" ADD CONSTRAINT "oauth_refresh_tokens_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth"."passkeys" ADD CONSTRAINT "passkeys_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth"."sessions" ADD CONSTRAINT "sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "accounts_userId_idx" ON "auth"."accounts" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "oauthAccessTokens_clientId_idx" ON "auth"."oauth_access_tokens" USING btree ("client_id");--> statement-breakpoint
CREATE INDEX "oauthAccessTokens_sessionId_idx" ON "auth"."oauth_access_tokens" USING btree ("session_id");--> statement-breakpoint
CREATE INDEX "oauthAccessTokens_userId_idx" ON "auth"."oauth_access_tokens" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "oauthAccessTokens_authorizationCodeId_idx" ON "auth"."oauth_access_tokens" USING btree ("authorization_code_id");--> statement-breakpoint
CREATE INDEX "oauthAccessTokens_refreshId_idx" ON "auth"."oauth_access_tokens" USING btree ("refresh_id");--> statement-breakpoint
CREATE UNIQUE INDEX "oauthClientResources_clientId_resourceId_uidx" ON "auth"."oauth_client_resources" USING btree ("client_id","resource_id");--> statement-breakpoint
CREATE INDEX "oauthClientResources_clientId_idx" ON "auth"."oauth_client_resources" USING btree ("client_id");--> statement-breakpoint
CREATE INDEX "oauthClientResources_resourceId_idx" ON "auth"."oauth_client_resources" USING btree ("resource_id");--> statement-breakpoint
CREATE INDEX "oauthClients_userId_idx" ON "auth"."oauth_clients" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "oauthConsents_clientId_idx" ON "auth"."oauth_consents" USING btree ("client_id");--> statement-breakpoint
CREATE INDEX "oauthConsents_userId_idx" ON "auth"."oauth_consents" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "oauthRefreshTokens_clientId_idx" ON "auth"."oauth_refresh_tokens" USING btree ("client_id");--> statement-breakpoint
CREATE INDEX "oauthRefreshTokens_sessionId_idx" ON "auth"."oauth_refresh_tokens" USING btree ("session_id");--> statement-breakpoint
CREATE INDEX "oauthRefreshTokens_userId_idx" ON "auth"."oauth_refresh_tokens" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "oauthRefreshTokens_authorizationCodeId_idx" ON "auth"."oauth_refresh_tokens" USING btree ("authorization_code_id");--> statement-breakpoint
CREATE INDEX "passkeys_userId_idx" ON "auth"."passkeys" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "passkeys_credentialID_idx" ON "auth"."passkeys" USING btree ("credential_id");--> statement-breakpoint
CREATE INDEX "sessions_userId_idx" ON "auth"."sessions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "verifications_identifier_idx" ON "auth"."verifications" USING btree ("identifier");