CREATE TABLE live_work (
 repo text NOT NULL,
 node_id text NOT NULL,
 generation integer NOT NULL,
 attempt_id text NOT NULL,
 session_id text NOT NULL,
 substrate_session integer,
 last_evidence_at text NOT NULL,
 PRIMARY KEY (repo, node_id),
 FOREIGN KEY (repo, node_id) REFERENCES workers(repo, node_id) ON DELETE CASCADE
);
