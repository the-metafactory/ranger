CREATE TABLE worker_placement (
 repo text NOT NULL,
 node_id text NOT NULL,
 root integer NOT NULL,
 config_file text NOT NULL,
 state_root text NOT NULL,
 intent text NOT NULL,
 PRIMARY KEY (repo, node_id),
 FOREIGN KEY (repo, node_id) REFERENCES workers(repo, node_id) ON DELETE CASCADE
);
