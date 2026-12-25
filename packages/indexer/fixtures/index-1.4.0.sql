-- SPDX-License-Identifier: Apache-2.0
-- A dump of the database that the indexer 1.4.0 wrote for two regtest blocks, the second with one P2MR Inscription.
-- The indexers 1.3.0 and 1.3.1, and the 1.5.0 code before `state_hash_rule`, wrote the same dump, byte for byte.
-- The indexer 1.2.0 wrote it without the `leaf_issuer_rule` row. store-old-database.test.ts loads it.
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE blocks (
  height INTEGER PRIMARY KEY,
  hash TEXT NOT NULL UNIQUE,
  prev_hash TEXT,
  state_hash TEXT NOT NULL
);
CREATE TABLE undo (
  height INTEGER PRIMARY KEY,
  payload TEXT NOT NULL
);
CREATE TABLE outputs (
  txid TEXT NOT NULL,
  vout INTEGER NOT NULL,
  value TEXT NOT NULL,
  height INTEGER NOT NULL,
  p2mr INTEGER,
  spent_height INTEGER,
  PRIMARY KEY (txid, vout)
);
CREATE INDEX outputs_spent ON outputs (spent_height);
CREATE TABLE inscriptions (
  id TEXT PRIMARY KEY,
  number INTEGER NOT NULL,
  payload TEXT NOT NULL,
  body BLOB NOT NULL,
  metadata BLOB,
  owner_address TEXT NOT NULL DEFAULT '',
  loc_state TEXT NOT NULL DEFAULT '',
  loc_txid TEXT,
  loc_vout INTEGER,
  loc_offset TEXT,
  leaf_issuer TEXT NOT NULL DEFAULT '',
  content_type TEXT NOT NULL DEFAULT '',
  created_height INTEGER NOT NULL DEFAULT 0,
  created_index INTEGER NOT NULL DEFAULT 0,
  n INTEGER NOT NULL DEFAULT 0,
  state_line BLOB
);
CREATE UNIQUE INDEX inscriptions_number ON inscriptions (number);
CREATE INDEX inscriptions_owner ON inscriptions (owner_address);
CREATE INDEX inscriptions_location ON inscriptions (loc_txid, loc_vout);
CREATE INDEX inscriptions_issuer ON inscriptions (leaf_issuer);
CREATE INDEX inscriptions_created ON inscriptions (created_height, created_index, n);
INSERT INTO meta (key, value) VALUES ('schema', '1');
INSERT INTO meta (key, value) VALUES ('leaf_issuer_rule', 'pins-1.1.0-binds-key');
INSERT INTO meta (key, value) VALUES ('network', 'regtest');
INSERT INTO meta (key, value) VALUES ('marker', '70696e73');
INSERT INTO meta (key, value) VALUES ('collection_schema', 'pins-collection/1');
INSERT INTO meta (key, value) VALUES ('genesis_id', '');
INSERT INTO meta (key, value) VALUES ('activation_height', '1');
INSERT INTO blocks (height, hash, prev_hash, state_hash) VALUES (1, 'cabdbdfa02c612a9652e5e4965db9180b25e68ffcdb4deb4b278992a3967c67f', NULL, 'fc3866a3262bd13b48b3dd2ac24d5b85e686cbcf0d58207ae2333f4d7d2f1600');
INSERT INTO blocks (height, hash, prev_hash, state_hash) VALUES (2, '3c2001aacceab201c95baff79bd10da83adf2ee27bf846777c8b78de5eed6ea5', 'cabdbdfa02c612a9652e5e4965db9180b25e68ffcdb4deb4b278992a3967c67f', '477449042ad07ef99e715af6330b70f2a6f2e4595a8029805a5a4bd960b6782c');
INSERT INTO undo (height, payload) VALUES (1, '{"hash":"cabdbdfa02c612a9652e5e4965db9180b25e68ffcdb4deb4b278992a3967c67f","created":[],"prior":[]}');
INSERT INTO undo (height, payload) VALUES (2, '{"hash":"3c2001aacceab201c95baff79bd10da83adf2ee27bf846777c8b78de5eed6ea5","created":["419a636ccc2aa55c7347c79971a738c3103b34254bd79c1a3d767df62a788b85i0"],"prior":[]}');
INSERT INTO outputs (txid, vout, value, height, p2mr, spent_height) VALUES ('88a67fbc74f415b866290b6487559d19cc5b24bd9172880bf98ba475cb6257a1', 0, '50', 1, 1, NULL);
INSERT INTO outputs (txid, vout, value, height, p2mr, spent_height) VALUES ('975fb86ba5a850a573de4e08a1df4beaec05b8c590d3dfabd97efb499a57e715', 0, '50', 2, 1, NULL);
INSERT INTO outputs (txid, vout, value, height, p2mr, spent_height) VALUES ('419a636ccc2aa55c7347c79971a738c3103b34254bd79c1a3d767df62a788b85', 0, '10000', 2, 1, NULL);
INSERT INTO inscriptions (id, number, payload, body, metadata, owner_address, loc_state, loc_txid, loc_vout, loc_offset, leaf_issuer, content_type, created_height, created_index, n, state_line) VALUES ('419a636ccc2aa55c7347c79971a738c3103b34254bd79c1a3d767df62a788b85i0', 0, '{"id":"419a636ccc2aa55c7347c79971a738c3103b34254bd79c1a3d767df62a788b85i0","txid":"419a636ccc2aa55c7347c79971a738c3103b34254bd79c1a3d767df62a788b85","n":0,"number":0,"flags":[],"bodyLength":1,"bodySha256":"4bf5122f344554c53bde2ebb8cd2b7e3d1600ad631c385a5d7cce23c7785459a","fields":[{"tag":1,"value":"746578742f706c61696e"}],"createdHeight":2,"createdIndex":1,"locationHeight":2,"leafIssuer":"0909090909090909090909090909090909090909090909090909090909090909","ownerScript":"52200404040404040404040404040404040404040404040404040404040404040404","ownerAddress":"qbrt1zqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqjczmzj","location":{"state":"located","txid":"419a636ccc2aa55c7347c79971a738c3103b34254bd79c1a3d767df62a788b85","vout":0,"offset":"0","script":"52200404040404040404040404040404040404040404040404040404040404040404"}}', X'01', NULL, 'qbrt1zqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqjczmzj', 'located', '419a636ccc2aa55c7347c79971a738c3103b34254bd79c1a3d767df62a788b85', 0, '0', '0909090909090909090909090909090909090909090909090909090909090909', 'text/plain', 2, 1, 0, X'3020343139613633366363633261613535633733343763373939373161373338633331303362333432353462643739633161336437363764663632613738386238356930203462663531323266333434353534633533626465326562623863643262376533643136303061643633316333383561356437636365323363373738353435396120746578742F706C61696E20343139613633366363633261613535633733343763373939373161373338633331303362333432353462643739633161336437363764663632613738386238353A303A302071627274317A71737A716770717971737A716770717971737A716770717971737A716770717971737A716770717971737A716770717971737A716A637A6D7A6A203220');
