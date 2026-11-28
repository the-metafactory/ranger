CREATE TABLE worker_stop_targets (
 repo text NOT NULL,
 node_id text NOT NULL,
 generation integer NOT NULL,
 targets text NOT NULL,
 PRIMARY KEY (repo, node_id)
);
