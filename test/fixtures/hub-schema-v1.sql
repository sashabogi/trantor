CREATE TABLE public.devices (
    org_id text NOT NULL,
    pubkey text NOT NULL,
    apns_token text NOT NULL,
    env text NOT NULL,
    bundle_id text NOT NULL,
    name text DEFAULT ''::text NOT NULL,
    created bigint NOT NULL,
    last_ok bigint DEFAULT 0 NOT NULL,
    preview_mode text DEFAULT 'project'::text NOT NULL,
    muted_projects jsonb DEFAULT '[]'::jsonb NOT NULL,
    CONSTRAINT devices_env_check CHECK ((env = ANY (ARRAY['sandbox'::text, 'production'::text]))),
    CONSTRAINT devices_preview_mode_check CHECK ((preview_mode = ANY (ARRAY['project'::text, 'private'::text])))
);
CREATE TABLE public.events (
    id bigint NOT NULL,
    org_id text NOT NULL,
    ts bigint NOT NULL,
    type text NOT NULL,
    project text,
    by_session text,
    task_id bigint,
    payload jsonb DEFAULT '{}'::jsonb NOT NULL
);
CREATE SEQUENCE public.events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;
ALTER SEQUENCE public.events_id_seq OWNED BY public.events.id;
CREATE TABLE public.identities (
    pubkey text NOT NULL,
    org_id text,
    name text NOT NULL,
    kind text NOT NULL,
    scopes jsonb DEFAULT '{}'::jsonb NOT NULL,
    enrolled_by text,
    created_at bigint NOT NULL,
    revoked_at bigint,
    CONSTRAINT identities_kind_check CHECK ((kind = ANY (ARRAY['human'::text, 'agent'::text, 'tool'::text])))
);
CREATE TABLE public.kv (
    org_id text NOT NULL,
    key text NOT NULL,
    value jsonb NOT NULL
);
CREATE TABLE public.messages (
    id bigint NOT NULL,
    org_id text NOT NULL,
    ts bigint NOT NULL,
    from_session text NOT NULL,
    to_session text NOT NULL,
    project text,
    text text NOT NULL,
    refs jsonb DEFAULT '[]'::jsonb,
    re bigint,
    wake boolean,
    kind text,
    options jsonb
);
CREATE TABLE public.org_members (
    org_id text NOT NULL,
    pubkey text NOT NULL,
    role text NOT NULL,
    added_at bigint NOT NULL,
    CONSTRAINT org_members_role_check CHECK ((role = ANY (ARRAY['owner'::text, 'admin'::text, 'member'::text])))
);
CREATE TABLE public.orgs (
    id text NOT NULL,
    name text NOT NULL,
    owner_pubkey text NOT NULL,
    created_at bigint NOT NULL
);
CREATE TABLE public.peers (
    session text NOT NULL,
    org_id text NOT NULL,
    pubkey text,
    project text,
    status text,
    hook_version text,
    last_seen bigint,
    online boolean DEFAULT false,
    delivered_up_to bigint DEFAULT 0,
    kind text,
    machine text,
    llm text,
    model text,
    account_identity jsonb,
    adapter_version text,
    unmerged jsonb
);
CREATE TABLE public.schema_meta (
    version integer NOT NULL,
    applied_at bigint NOT NULL
);
CREATE TABLE public.tasks (
    id bigint NOT NULL,
    org_id text NOT NULL,
    project text,
    title text NOT NULL,
    status text NOT NULL,
    assignee text,
    source text,
    difficulty text,
    model text,
    phase text,
    cost_usd double precision,
    deps jsonb DEFAULT '[]'::jsonb,
    history jsonb DEFAULT '[]'::jsonb,
    created bigint,
    updated bigint,
    extra jsonb DEFAULT '{}'::jsonb
);
CREATE TABLE public.turns (
    org_id text NOT NULL,
    id text NOT NULL,
    ts bigint NOT NULL,
    project text NOT NULL,
    agent text NOT NULL,
    persona text NOT NULL,
    machine text NOT NULL,
    outcome text NOT NULL,
    model text NOT NULL,
    duration_ms bigint,
    tokens bigint,
    card bigint,
    "row" jsonb NOT NULL
);
ALTER TABLE ONLY public.events ALTER COLUMN id SET DEFAULT nextval('public.events_id_seq'::regclass);
ALTER TABLE ONLY public.devices
    ADD CONSTRAINT devices_pkey PRIMARY KEY (org_id, apns_token);
ALTER TABLE ONLY public.events
    ADD CONSTRAINT events_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.identities
    ADD CONSTRAINT identities_pkey PRIMARY KEY (pubkey);
ALTER TABLE ONLY public.kv
    ADD CONSTRAINT kv_pkey PRIMARY KEY (org_id, key);
ALTER TABLE ONLY public.messages
    ADD CONSTRAINT messages_pkey PRIMARY KEY (org_id, id);
ALTER TABLE ONLY public.org_members
    ADD CONSTRAINT org_members_pkey PRIMARY KEY (org_id, pubkey);
ALTER TABLE ONLY public.orgs
    ADD CONSTRAINT orgs_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.peers
    ADD CONSTRAINT peers_pkey PRIMARY KEY (org_id, session);
ALTER TABLE ONLY public.schema_meta
    ADD CONSTRAINT schema_meta_pkey PRIMARY KEY (version);
ALTER TABLE ONLY public.tasks
    ADD CONSTRAINT tasks_pkey PRIMARY KEY (org_id, id);
ALTER TABLE ONLY public.turns
    ADD CONSTRAINT turns_pkey PRIMARY KEY (org_id, id);
CREATE INDEX events_org_proj ON public.events USING btree (org_id, project, ts DESC);
CREATE INDEX events_org_ts ON public.events USING btree (org_id, ts DESC);
CREATE INDEX events_task ON public.events USING btree (org_id, task_id) WHERE (task_id IS NOT NULL);
CREATE INDEX events_type ON public.events USING btree (org_id, type, ts DESC);
CREATE INDEX messages_org_to ON public.messages USING btree (org_id, to_session, id DESC);
CREATE INDEX tasks_org_proj ON public.tasks USING btree (org_id, project, status);
CREATE INDEX turns_org_project_agent ON public.turns USING btree (org_id, project, agent, ts DESC);
CREATE INDEX turns_org_ts ON public.turns USING btree (org_id, ts DESC);
ALTER TABLE ONLY public.identities
    ADD CONSTRAINT identities_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.orgs(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.org_members
    ADD CONSTRAINT org_members_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.orgs(id) ON DELETE CASCADE;
