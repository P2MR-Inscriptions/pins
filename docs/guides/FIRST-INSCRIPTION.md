<!-- SPDX-License-Identifier: Apache-2.0 -->

# Your first P2MR Inscription

From a clone of this repository to a confirmed P2MR Inscription that the reference indexer reports and the reference explorer shows: first on a private regtest node, then on mainnet. Every command here is a command of this repository, and a test keeps them in step with the code (`packages/protocol/docs-commands.test.ts`). The versions it was run with are in [Pinned versions](../PINNED_VERSIONS.md).

A P2MR Inscription is inscribed by the reference inscriber (`npm run inscribe`), not by a wallet. Qbit Wallet can pay the funding address and can hold the result, but it cannot sign the reveal and it does not keep a P2MR Inscription out of a payment: read [Qbit Wallet v1.0.12 and P2MR Inscriptions](../PINNED_VERSIONS.md#qbit-wallet-v1012-and-p2mr-inscriptions) before you send one to it.

## 1. On regtest

Regtest is a private chain on your computer, and its coins have no value. Do this first, with the same kind of body you mean to inscribe on mainnet.

1. Follow steps 1 to 4 of [Five minutes on regtest](QUICKSTART.md), in one terminal. They start a node and the indexer, inscribe `note.txt` as one P2MR Inscription and read it back. Keep the terminal open: the steps below use its variables (`$PINS`, `$W`, `$INDEXER`, `$SINGLE_ID`) and its `q` and `qw` functions.
2. Mine five more blocks, so that the reveal has 6 confirmations, the number the mainnet checks use:

   ```bash
   q generatetoaddress 5 "$(qw funds getnewaddress)" > /dev/null
   q getrawtransaction "${SINGLE_ID%i0}" true | grep '"confirmations"'
   ```

3. Start the reference explorer on the same indexer (the command that `npm start` runs, so that `kill` below stops it). The empty `MANIFEST` keeps it from featuring a collection that is not on your chain ([the explorer](../../explorer/README.md#over-a-regtest-node-of-your-own)):

   ```bash
   cd "$PINS/explorer"
   npm ci --ignore-scripts
   MANIFEST= INDEXER_URL="$INDEXER" PORT=8081 node --no-warnings --experimental-strip-types server/index.ts > "$W/explorer.log" 2>&1 &
   EXPLORER_PID=$!
   until curl -sf http://127.0.0.1:8081/api/status > /dev/null; do sleep 1; done
   echo "http://127.0.0.1:8081/#/inscription/$SINGLE_ID"
   ```

4. Open the address it prints. The page shows `P2MR Inscription #0`, the body `hello from regtest`, an **On-chain** badge, the content type, the content SHA-256 and the current owner, which is the `--creator` address. The same answer is at `/api/inscription/<id>`, where `chain` is `confirmed`: the block that holds the reveal is inside the tip the indexer has read.
5. Stop everything with `kill "$EXPLORER_PID"`, then step 5 of the quickstart.

Testnet4 takes the same commands with `--network testnet4`, and `--confirm-network testnet4` on `preflight`, `broadcast` and the indexer. The node's RPC port there is 48352. This repository records no testnet4 run, and testnet4 coins come from outside it.

## 2. On mainnet

A mainnet launch spends real QBT and cannot be undone. Go through [the mainnet launch checklist](MAINNET-CHECKLIST.md) as you do this; the steps below are its single P2MR Inscription path.

You need a synced Qbit Core v1.0.1 node with `-txindex`, RPC on `127.0.0.1:8352`, and its cookie in its data directory (`~/.qbit` below; [Log in to your node](NODE-LOGIN.md)). You need a second machine with no network for the key, with a clone of this repository at the same commit.

1. **Key, offline.** On the machine with no network, without `PINS_KEY_PASSPHRASE` set (`keygen` asks for the passphrase):

   ```bash
   npm run inscribe -- keygen --no-sale --out issuer.key
   npm run inscribe -- address --pub issuer.key.pub.json --network mainnet
   ```

   Copy `issuer.key.pub.json` to the online machine. Keep two encrypted copies of `issuer.key` in two places, apart from the passphrase.

2. **Fund.** Pay the `mainnet funding address` that `address` printed, once, from any wallet. Qbit Wallet can do it. Wait for 6 confirmations, then on the online machine:

   ```bash
   npm run inscribe -- utxo --pub issuer.key.pub.json --network mainnet --rpc http://127.0.0.1:8352/ --rpc-datadir ~/.qbit --out utxo.json
   ```

3. **Plan, online, with no key.** Choose two addresses you control that differ from each other and from the funding address: `--creator` receives the P2MR Inscription, `--change` the rest. Put `--creator` in an account you never pay from.

   ```bash
   npm run inscribe -- plan --single --body note.txt --content-type "text/plain;charset=utf-8" --pub issuer.key.pub.json --utxo utxo.json --creator CREATOR_ADDRESS --change CHANGE_ADDRESS --fee-rate 1 --network mainnet --out plan.json
   ```

   `plan` prints the fee of each transaction, the postage, the owner, the change and the id of the P2MR Inscription (the reveal txid, then `i0`). Nothing is sent.

4. **Sign, offline,** with the same files and the same two addresses (`sign` does not read them from the plan):

   ```bash
   npm run inscribe -- sign --single --body note.txt --content-type "text/plain;charset=utf-8" --key issuer.key --plan plan.json --utxo utxo.json --creator CREATOR_ADDRESS --change CHANGE_ADDRESS --out plan.signed.json
   ```

5. **Check, online.** Every row must say `PASS`:

   ```bash
   npm run mainnet:preflight -- --single --body note.txt --content-type "text/plain;charset=utf-8" --network mainnet --confirm-network mainnet --plan plan.json --signed plan.signed.json --utxo utxo.json --pub issuer.key.pub.json --rpc http://127.0.0.1:8352/ --rpc-datadir ~/.qbit
   ```

6. **Broadcast,** without `--mine`. It sends the fan-out, waits until it confirms, then sends the reveal and waits again. Keep `plan.signed.json` and what it prints.

   ```bash
   npm run inscribe -- broadcast --plan plan.signed.json --network mainnet --confirm-network mainnet --rpc http://127.0.0.1:8352/ --rpc-datadir ~/.qbit
   ```

### Fees

- The fee rate is a whole number of bits per vbyte, from 1 to 200 (the `fee rate` row of `preflight`). Qbit Core's minimum relay rate is 250 bits per 1,000 vbytes, so 1 is enough when blocks are not full. Choose more when they are.
- A single-key P2MR input carries a 3,680-byte signature and weight has no witness discount on Qbit, so the fee is mostly the signatures. On regtest at 1 bit/vB, a 19-byte text body cost 3,937 bits for the fan-out and 3,947 bits for the reveal, 7,884 bits in all. A larger body adds about one bit per byte at that rate.
- The P2MR Inscription output holds 10,000 bits of postage, which stay with it. The rest of the funding output comes back as change.

## 3. Verify it

Read the result from an indexer, not from your own plan:

1. Index mainnet from the activation height (161948 is the default with `--network mainnet`). The first catch-up reads every block from there and takes a while; the API answers when it is done.

   ```bash
   npm run indexer:serve -- --db index.sqlite --rpc http://127.0.0.1:8352/ --rpc-datadir ~/.qbit --network mainnet --confirm-network mainnet
   ```

2. When the reveal has 6 confirmations, `/inscription/{id}` on the indexer (`http://127.0.0.1:8787`) shows the content type, the body hash (`bodySha256`, the SHA-256 of your file), the location and the `ownerAddress` you gave as `--creator`. `/content/{id}` is the body.
3. The reference explorer shows it the same way as on regtest: from `explorer/`, `MANIFEST= INDEXER_URL=http://127.0.0.1:8787 PORT=8081 npm start`, then `http://127.0.0.1:8081/#/inscription/<id>`.
4. On `mempool.qbit.org`, the page of the reveal transaction (`/tx/<reveal txid>`) shows a `PINS` button on the input that carries the envelope, which opens its content type and body. That page reads the envelope only. The number, the owner and the location come from a PINS indexer.

Then keep the output safe: do not spend it as a fee or in a payment, and move it only with the PINS tools ([Sell and trade](SALE-AND-TRADE.md)).
