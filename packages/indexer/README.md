<!-- SPDX-License-Identifier: Apache-2.0 -->

# Indexer

Reads a local Qbit node and serves a read-only HTTP API on `127.0.0.1`. It follows the chain after the first catch-up. It does not broadcast.

`npm run indexer:serve` starts it. The routes, the optional `offset` and `limit` of the list endpoints, the standards that `/status` lists, and the per-tip cache are described in `docs/indexer/API.md`. Pass `--collection` with a collection profile when reserve checks should use that profile. The profile is not hardcoded here. Pass `--genesis` with a P2MR Inscription id when the collection view must use that genesis and not the first valid one. The HTTP API does not listen until the catch-up at start has finished. On a first run against a synced mainnet node that can take a while, and until it finishes `/status` and the explorer have nothing to reach. During that catch-up the indexer writes a progress line to stderr (height, percent of this catch-up from the start height, blocks per second, and an ETA), at most every five seconds. `--prefetch` (or `PINS_PREFETCH`) is how many later blocks to fetch ahead, 8 by default, from 1 to 32; they are still applied in height order. Catch-up writes blocks in SQLite batches of 64; a crash drops only the open batch, and the next start continues from the last committed tip. Blocks are fetched as raw bytes (`getblock` verbosity 0). Input values come from outputs this indexer already stored; a block that spends an unknown output is fetched again at verbosity 3 (`vin[].prevout`, exact 8-decimal amounts). Qbit Core v1.0.1 fills prevout from undo data for unpruned blocks on the best chain. A missing prevout stops the indexer; there is no `getrawtransaction` fallback. A pruned node is an edge case: it may omit prevout, and the indexer then stops with that error. A node run with `-txindex` and without pruning remains the requirement. After the API is up, the indexer keeps polling for new blocks. Node calls use `fetch`, so the HTTP API keeps answering while a call is in flight. When the node does not answer while the indexer is polling (a restart, a timeout, a block index that is still loading), the indexer logs it, waits 1 s, then 2 s, doubling up to 60 s, and tries again. After 30 failed calls in a row it stops with the last error. An error from the indexer itself, such as a refused chain, a reorg deeper than the undo log, or a pruned witness, stops it at once. A failure during the first catch-up at start also stops it.

The process has three threads: one follows the node and is the only one that writes, one answers `/collection` and `/pieces`, and one listens and answers everything else. Reads go on while a block is indexed, and every answer is of one committed tip. If a thread fails, the process exits with `1` and says why; `SIGTERM` and `SIGINT` stop it cleanly with `0`. `--db` must be a file, because the threads share it. The details are in [the API document](../../docs/indexer/API.md#reads-while-a-block-is-indexed).

Node may print an `ExperimentalWarning` about SQLite when the indexer starts. The tools use Node's built-in `node:sqlite`. The warning is harmless and can be ignored. A complete mainnet command, with a cookie login and the checks to run after catch-up, is in [the Flatbits example](../../docs/examples/flatbits.md#verify-the-example). Running the indexer as a service is in [the deploy guide](../../docs/guides/DEPLOY.md).

`npm run indexer:serve -- --help` prints the same list. Two flags are required, `--db` and `--rpc`, and the login is one of three kinds.

| Flag | Default | Meaning |
|---|---|---|
| `--db <file>` | none (required) | SQLite database. Created when missing. It records the network, marker, schema, activation height and genesis. One indexer per file |
| `--rpc <url>` | none (required) | The node's RPC URL. A URL with credentials is refused |
| `--rpc-user`, `--rpc-password` | none | A user and a password. `QBIT_RPC_USER` and `QBIT_RPC_PASSWORD` keep them off the command line |
| `--rpc-cookie-file <file>` | none | The node's cookie file, read for every call. `QBIT_RPC_COOKIE_FILE`. Loopback RPC only |
| `--rpc-datadir <dir>` | none | The node's data directory; its cookie for `--network` is used. `QBIT_RPC_DATADIR` |
| `--network <name>` | `regtest` | `regtest`, `testnet4` or `mainnet` |
| `--confirm-network <name>` | none | Required on `testnet4` and `mainnet`: the same word as `--network` |
| `--port <n>` | `8787` | API port on `127.0.0.1` |
| `--activation <height>` | `161948` on mainnet, `0` otherwise | First block to index |
| `--marker <text>` | `pins` | Envelope marker. Mainnet accepts `pins` only |
| `--schema <name>` | `pins-collection/1` | Collection schema. Mainnet accepts `pins-collection/1` and `pins-collection/2` only |
| `--poll <seconds>` | `15` | Gap between checks for new blocks and reorganizations |
| `--collection <file>` | none | A collection profile (JSON), so the indexer can reproduce the creator reserve |
| `--genesis <id>` | none | Accept only this P2MR Inscription ID as the genesis of the collection |
| `--allow-host <names>` | none | Comma-separated `Host` header values the API accepts besides `127.0.0.1`, `localhost` and `[::1]` |
| `--prefetch <n>` | `8` | How many later blocks to fetch ahead (1 to 32). `PINS_PREFETCH` is the same |
| `--no-follow` | off | Do one catch-up, keep serving, and do not poll for new blocks |

The login is one kind only. A flag wins over the variable of the same kind. More on it is in [NODE-LOGIN.md](../../docs/guides/NODE-LOGIN.md).

The database file records the network, the envelope marker, the collection schema, the activation height and the genesis given with `--genesis`. Opening it with another network, marker, schema or genesis, or following it from another activation height, is refused with a message that names the original option. Use the original options, or a new database file. Run one indexer on a file: the numbers and the state hash are computed from the memory of the process that writes. Each write transaction checks that the file still ends at the block this process wrote last. If another process has written, the write is refused with a message, and the indexer stops. `store.resync()` forgets the chain data and the activation height, so the next start may use another one. The file also carries a state-hash rule mark (`state_hash_rule`). A database without it that holds blocks was written by an older indexer, whose stored state hashes cannot be trusted: it is refused, and the file and its write-ahead log keep every byte (a refused start may add a `-shm` file, SQLite's index of a log that was left there, which holds no data). Start with a new database file and keep the old one ([upgrading](../../docs/guides/DEPLOY.md#indexer)). An older file that holds no block is adopted. The threads that answer requests open the file read-only: they refuse the same files, and never create a table, add the mark or change the journal mode. The undo log keeps the last 1,000 blocks. A database that held fewer undo rows reaches that depth as new blocks arrive.

The `outputs` table holds the outputs that are unspent and the outputs spent in the last blocks the undo log covers. A spent output is deleted once the undo of the block that spent it is. Bodies stay in SQLite and are read on demand. The process holds in memory only the P2MR Inscriptions of the open reorganization window. Lists and lookups use the SQLite index. The state hash of each block is still the PINS-2 SHA-256 of the whole preimage; that cost grows with the set and cannot be bounded without changing the digest. Unchanged line bytes are cached and stored so the preimage is not re-encoded.
