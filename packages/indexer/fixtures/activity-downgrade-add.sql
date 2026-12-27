-- SPDX-License-Identifier: Apache-2.0
-- A dump of the database that this indexer wrote with its activity history, after an older version
-- added block 3 in it. The older version writes blocks without their time and transaction count, and
-- leaves the activity rows and activity_tip as they were. The releases 1.4.0 (tag v1.4.0), 1.5.0 and 1.6.0 wrote this
-- dump, byte for byte. activity.test.ts loads it.
CREATE TABLE activity (
  seq             INTEGER PRIMARY KEY AUTOINCREMENT,
  height          INTEGER NOT NULL,
  event_index     INTEGER NOT NULL,
  inscription_id  TEXT    NOT NULL,
  number          INTEGER NOT NULL,
  kind            TEXT    NOT NULL,
  txid            TEXT    NOT NULL,
  tx_index        INTEGER NOT NULL,
  vin             INTEGER,
  from_state      TEXT,
  from_txid       TEXT, from_vout INTEGER, from_offset TEXT,
  from_address    TEXT NOT NULL DEFAULT '',
  from_script     TEXT NOT NULL DEFAULT '',
  to_state        TEXT NOT NULL,
  to_txid         TEXT, to_vout INTEGER, to_offset TEXT,
  to_address      TEXT NOT NULL DEFAULT '',
  to_script       TEXT NOT NULL DEFAULT '',
  via_fee         INTEGER NOT NULL DEFAULT 0,
  coinbase_txid   TEXT,
  tx_fee_offset   TEXT,
  coinbase_offset TEXT,
  from_direction  TEXT,
  to_direction    TEXT,
  UNIQUE (height, event_index)
);
INSERT INTO "activity" VALUES (1, 1, 0, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaai0', 0, 'inscribed', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 1, 0, NULL, NULL, NULL, NULL, '', '', 'located', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 0, '0', 'qbrt1zqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqstsjc9l', '52200101010101010101010101010101010101010101010101010101010101010101', 0, NULL, NULL, NULL, NULL, 'inscribed');
INSERT INTO "activity" VALUES (2, 2, 0, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaai0', 0, 'moved', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 1, 0, 'located', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 0, '0', 'qbrt1zqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqstsjc9l', '52200101010101010101010101010101010101010101010101010101010101010101', 'located', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 0, '0', 'qbrt1zqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqxx4lsh', '52200202020202020202020202020202020202020202020202020202020202020202', 0, NULL, NULL, NULL, 'sent', 'received');
CREATE TABLE blocks (
  height INTEGER PRIMARY KEY,
  hash TEXT NOT NULL UNIQUE,
  prev_hash TEXT,
  state_hash TEXT NOT NULL
, time INTEGER, tx_count INTEGER);
INSERT INTO "blocks" VALUES (1, '0000000000000000000000000000000000000000000000000000000000000001', NULL, '83dec5b7a348b8dc25ca774bd00f2b6de1546468e90a68330954b8191d313394', 1700000001, 2);
INSERT INTO "blocks" VALUES (2, '0000000000000000000000000000000000000000000000000000000000000002', '0000000000000000000000000000000000000000000000000000000000000001', '927a104f5fa9a0e7ce05fa003330cf0e5986d06a0426ac562488a5a81e8bd78a', 1700000002, 2);
INSERT INTO "blocks" VALUES (3, '0000000000000000000000000000000000000000000000000000000000000003', '0000000000000000000000000000000000000000000000000000000000000002', '4e6cb0f9c1ed433add216a502a0b08dc76acaf6b8c6101324df95f41c24896fd', NULL, NULL);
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
INSERT INTO "inscriptions" VALUES ('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaai0', 0, '{"id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaai0","txid":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","n":0,"number":0,"flags":[],"bodyLength":1,"bodySha256":"4bf5122f344554c53bde2ebb8cd2b7e3d1600ad631c385a5d7cce23c7785459a","fields":[{"tag":1,"value":"746578742f706c61696e"}],"createdHeight":1,"createdIndex":1,"locationHeight":2,"leafIssuer":"0707070707070707070707070707070707070707070707070707070707070707","ownerScript":"52200202020202020202020202020202020202020202020202020202020202020202","ownerAddress":"qbrt1zqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqxx4lsh","location":{"state":"located","txid":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","vout":0,"offset":"0","script":"52200202020202020202020202020202020202020202020202020202020202020202"}}', X'01', NULL, 'qbrt1zqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqxx4lsh', 'located', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 0, '0', '0707070707070707070707070707070707070707070707070707070707070707', 'text/plain', 1, 1, 0, X'3020616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616930203462663531323266333434353534633533626465326562623863643262376533643136303061643633316333383561356437636365323363373738353435396120746578742f706c61696e20626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262623a303a302071627274317a716770717971737a716770717971737a716770717971737a716770717971737a716770717971737a716770717971737a716770717878346c7368203220');
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT INTO "meta" VALUES ('schema', '1');
INSERT INTO "meta" VALUES ('leaf_issuer_rule', 'pins-1.1.0-binds-key');
INSERT INTO "meta" VALUES ('state_hash_rule', 'pins-1.5.0');
INSERT INTO "meta" VALUES ('activity_rule', 'pins-activity/1');
INSERT INTO "meta" VALUES ('activity_complete', '1');
INSERT INTO "meta" VALUES ('activity_tip', '2:0000000000000000000000000000000000000000000000000000000000000002');
INSERT INTO "meta" VALUES ('network', 'regtest');
INSERT INTO "meta" VALUES ('marker', '70696e73');
INSERT INTO "meta" VALUES ('collection_schema', 'pins-collection/1');
INSERT INTO "meta" VALUES ('genesis_id', '');
INSERT INTO "meta" VALUES ('activation_height', '1');
INSERT INTO "meta" VALUES ('activity_from', '1');
CREATE TABLE outputs (
  txid TEXT NOT NULL,
  vout INTEGER NOT NULL,
  value TEXT NOT NULL,
  height INTEGER NOT NULL,
  p2mr INTEGER,
  spent_height INTEGER,
  PRIMARY KEY (txid, vout)
);
INSERT INTO "outputs" VALUES ('cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc0001', 0, '50', 1, 1, NULL);
INSERT INTO "outputs" VALUES ('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 0, '10000', 1, 1, 2);
INSERT INTO "outputs" VALUES ('cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc0002', 0, '50', 2, 1, NULL);
INSERT INTO "outputs" VALUES ('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 0, '10000', 2, 1, NULL);
INSERT INTO "outputs" VALUES ('cc3', 0, '50', 3, 1, NULL);
INSERT INTO "sqlite_sequence" VALUES ('activity', 2);
CREATE TABLE undo (
  height INTEGER PRIMARY KEY,
  payload TEXT NOT NULL
);
INSERT INTO "undo" VALUES (1, '{"hash":"0000000000000000000000000000000000000000000000000000000000000001","created":["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaai0"],"prior":[]}');
INSERT INTO "undo" VALUES (2, '{"hash":"0000000000000000000000000000000000000000000000000000000000000002","created":[],"prior":[{"id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaai0","location":{"state":"located","txid":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","vout":0,"offset":"0","script":"52200101010101010101010101010101010101010101010101010101010101010101"},"locationHeight":1,"ownerScript":"52200101010101010101010101010101010101010101010101010101010101010101","ownerAddress":"qbrt1zqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqstsjc9l","flags":[]}]}');
INSERT INTO "undo" VALUES (3, '{"hash":"0000000000000000000000000000000000000000000000000000000000000003","created":[],"prior":[]}');
CREATE INDEX activity_from        ON activity (from_address, height, event_index);
CREATE INDEX activity_inscription ON activity (inscription_id, height, event_index);
CREATE INDEX activity_to          ON activity (to_address, height, event_index);
CREATE INDEX inscriptions_created ON inscriptions (created_height, created_index, n);
CREATE INDEX inscriptions_issuer ON inscriptions (leaf_issuer);
CREATE INDEX inscriptions_location ON inscriptions (loc_txid, loc_vout);
CREATE UNIQUE INDEX inscriptions_number ON inscriptions (number);
CREATE INDEX inscriptions_owner ON inscriptions (owner_address);
CREATE INDEX outputs_spent ON outputs (spent_height);
