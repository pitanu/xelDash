# Connecting miners

The easiest way: open the dashboard's **Connect** page (`#/connect`; **Mine here** for a public server's visitors). It shows
your server's real address and port, your wallet address, and a ready-made command for each miner, each with a copy button,
then lists your workers as they connect. The **Get started** page (`#/setup`) shows the same settings during a first install.

Point miners at the Stratum port it shows (3333 by default), not the dashboard's port: the dashboard does not take miners.

By hand: use your own XELIS address as the user name. The worker name is optional but shows up on
the dashboard, so name each rig. Miners that have a single "user" or "wallet" field can send
`address.worker` (for example `xel:abc....rig1`); xelDash splits it at the dot.

| Miner type | Pool URL | User / worker |
|------------|----------|---------------|
| Stratum (Rigel, SRBMiner, lolMiner, ...) | `stratum+tcp://<host>:3333` | `<your xel: address>` / `<rig name>` |
| Stratum over TLS (if enabled) | `stratum+ssl://<host>:3334` | same |
| Official `xelis_miner` (getwork) | `--daemon-address ws://<host>:8090 --miner-address <address> --worker <rig>` | |

`<host>` is the machine running xelDash. The miner's own address is what gets paid: xelDash
never holds funds, so rewards go straight to the address in the miner's settings.

## With two servers

If you run a two-server cluster (`./xeldash.sh cluster setup`; see [Operations](OPERATIONS.md#redundancy-two-servers)), point
every miner at the **shared address** the setup printed, not at either server's own address, and use the same settings
as above. The shared address always leads to the server that can mine, so a rig needs no second pool entry and no change
when a server fails or restarts. Rigs reconnect by themselves within seconds.

## Mine on this computer

xelDash can run a CPU miner next to itself, on the computer it is installed on. It is off by default. Turn it on with
`xeldash miner on` (Linux: `./xeldash.sh miner on`), and off with `miner off`; `miner status` and `miner logs` show how it is doing.
Turning it on or off leaves Stratum running, so other rigs keep mining. The command adds `miner` to `COMPOSE_PROFILES` in `.env`; you
can also do that yourself and run `xeldash start` (that restarts Stratum once). Either way, the miner then starts with xelDash.

Know before you turn it on:

- It is [hooXpu](https://hooxpu.foztor.net/), Foztor's miner: **closed source, and it keeps a 0.25% fee for its author**, mined through a
  pool of the author's choice (1% on pools; see [hooXpu](#hooxpu)). xelDash itself takes nothing. It is downloaded from its own release page and checked against a checksum
  in `docker-compose.yml`, and it needs the internet at every start.
- It runs in its own container, which can reach Stratum and the internet, but not the database, the nodes' RPC or your files.
- It uses the whole processor unless you set a number of threads. Other containers go first, but the computer may still feel slow.
- It needs a 64-bit Intel or AMD processor with AVX2, and mainnet. It does not use a graphics card.
- If `XELDASH_ALLOWED_NETWORKS` is a list of your own, add Docker's network to it (`172.16.0.0/12`), or Stratum refuses the miner.

| Setting | Default | |
|---|---|---|
| `XELDASH_MINER_ADDRESS` | empty | The address it mines to; empty means `XELIS_DEFAULT_ADDRESS`. An address set only in the dashboard is not seen here |
| `XELDASH_MINER_WORKER` | `xeldash-cpu` | Its name on the dashboard |
| `XELDASH_MINER_THREADS` | empty | Threads; empty lets the miner choose, usually all of them |

After changing one, run `xeldash miner on` again.

## Example: Rigel

```sh
rigel -a xelishashv3 -o stratum+tcp://192.168.1.10:3333 -u xel:YOUR_ADDRESS -w rig1
```

## Difficulty

Share difficulty adjusts to each rig automatically (one share about every 5 seconds, the block time). To fix
it instead, put `d=<difficulty>` in the Stratum password, for example `-p d=50000`. It is
never set below `STRATUM_MIN_DIFFICULTY`. A fixed difficulty helps GPUs that dislike
retargeting; a good value gives one share every few seconds.

## Which miners are tested

| Miner | Protocol | Status |
|-------|----------|--------|
| Rigel 1.23.0 | Stratum | Tested on mainnet with a GPU; also reported working by a community tester |
| hooXpu 2.1.1 | Stratum | Tested on mainnet with a GPU (RTX 3060 Ti, in Docker on Windows): 17 shares accepted, none rejected. 2.0.3 needs xelDash 0.9.2 or newer; see below |
| hooXpu 2.3.9 | Stratum | Tested on mainnet with a processor (Ryzen 9 7900X, in Docker on Windows), with the 0.25% fee: over 100 shares accepted, none rejected. On a GPU it also takes the 0.25% fee, but no share was seen in a two-minute try on a card busy with another miner |
| `xelis_miner` 1.21.3 | Getwork | Tested on devnet |
| xelDash test miner (a development tool, not for mining) | Stratum, TLS | Tested on devnet |
| SRBMiner-MULTI | Stratum | **Reported working** by a community tester on Linux; on the maintainer's Windows tries (3.0.6, 3.7.1) no shares were seen; see below |
| OneZeroMiner | Stratum | **Reported working** by a community tester on Linux |
| ForgeMiner | Stratum | **Reported working** by a community tester on Linux |
| BzMiner, lolMiner | Stratum | **Not tested** (see below) |

"Reported working": a community tester mined with it through xelDash 0.1.0 on Lubuntu (miner versions not given). A
[miner compatibility report](https://github.com/pitanu/xelDash/issues/new?template=miner_compatibility.yml) with the version and
settings you used makes an entry firmer.

**SRBMiner-MULTI.** A community tester reports it working through xelDash on Linux (Lubuntu). On the maintainer's Windows computer it
was tried on mainnet with a GPU and a processor (3.7.1, and the older 3.0.6). It connects, logs in and is sent
jobs, and its console shows them arriving, but in every try it stopped hashing within about ten seconds and **never sent a share**: not
one accepted or rejected share was recorded. The traffic was recorded and matches the
[XELIS Stratum specification](https://docs.xelis.io/developers-api/stratum), and Rigel and `xelis_miner` work with the same server, so the
cause is not known: it may be something in SRBMiner, or something xelDash sends it that the specification does not cover. It does show
that SRBMiner logs in with `solo:` before the address and, when it reconnects, sends a session id where the specification has the
algorithm list; xelDash accepts both since this version (before it, SRBMiner could not even log in). It also takes a 1.5% fee. Use
`--algorithm xelishashv3 --pool HOST:3333 --wallet YOUR_ADDRESS --worker rig1 --password x`, and please report what you see.

### hooXpu

Foztor's miner ([hooxpu.foztor.net](https://hooxpu.foztor.net/)) mines XELIS on NVIDIA GPUs from Pascal on and on
x64 processors with AVX2, alone or dual-mined with another coin. It runs on Linux, HiveOS, or Windows through WSL2 (there is no
Windows program). Use **2.3.9 or newer** for the lower fee below; 2.1.1 or newer works with any xelDash version. 2.0.3 needs xelDash 0.9.2 or
newer: it took the miner's public key from the login reply rather than from the message that follows the login, and before 0.9.2 that
reply held zeros, so every share was rejected as below the difficulty. Mine XELIS on the GPU alone with:

```
./hooXpu --xel --disable-cpu -o stratum+tcp://HOST:3333 -u YOUR_ADDRESS.rig1 -p x
```

Or use its `mine_xel_gpu.sh` after editing `wallets.conf`: set `XEL_WALLET` to your address, `XEL_URL1` to this server,
`WORKER` to the rig's name, and `XEL_URL2` to an empty value. As shipped, `wallets.conf` holds the author's own wallets and a
public pool as the second XELIS pool. On each start it fetches a key for its mining code from the author's server over HTTPS, so it
needs the internet and the usual certificates (in a bare Docker container, install `ca-certificates`); without them it stops with
"XelisV3 initialization or self-test failed". In the test, 2.0.3 hashed about 7 kH/s on an RTX 3060
Ti, as Rigel does on the same card. In Docker Desktop on the same Windows computer as xelDash, the server is `host.docker.internal`
and the port is the one xelDash publishes.

**Its fee is 0.25% on xelDash** instead of the usual 1%, by agreement with Foztor, and it goes to Foztor, not to xelDash. It needs
hooXpu 2.3.9 or newer, xelDash 0.10.0 or newer, and your own full address in `-u`: the miner checks that the server says it is
xelDash and that the work pays that address, and otherwise keeps 1%. There is nothing to turn on. Its log says which one you have:

```
XEL: real solo work + xelDash label detected; DevFee set to 0.25%
```

To mine on a processor instead of a card, use `--disable-gpu` in place of `--disable-cpu`; on the computer xelDash runs on,
[`xeldash miner on`](#mine-on-this-computer) does it for you.

### Other miners

BzMiner and OneZeroMiner list XELIS (`xelishashv3`) in their own documentation, and their example
settings are below, adapted to xelDash. OneZeroMiner has since been reported working by a community tester; BzMiner has **not** been
run against xelDash, so treat its line as a starting point and tell us what happens. (An attempt to try them on the maintainer's Windows computer was cut short: the programs disappeared right after unpacking or
after their first run, most likely removed by Windows Defender, which often flags mining programs, and an unattended try with BzMiner
did not connect, for a reason that was not looked into.) Replace `HOST` with this server's address and `YOUR_ADDRESS` with your
wallet address:

```
bzminer.exe -a xelis -p stratum+tcp://HOST:3333 -w YOUR_ADDRESS --pass x --worker rig1
onezerominer.exe -a xelis -o stratum+tcp://HOST:3333 -w YOUR_ADDRESS --worker rig1
```

Use the miner's own help for the exact option names if one of these is refused (versions differ), and do not run the `.bat` examples
that come with a miner without editing them: they contain the miner author's own wallet address. lolMiner's release notes do not mention
XELIS, and it could not be checked, so do not count on it.

Miners that follow the [XELIS Stratum protocol](https://docs.xelis.io/developers-api/stratum)
should work. If yours does not, or you have tried one that is not listed, please open a
"Miner compatibility report" issue; it helps a lot.

## Things that look odd but are fine

- **The miner says "block found" for every share** on getwork: the official miner does that
  for each share it submits. Only real blocks are submitted to the node.
- **A few stale shares** right after each block. Blocks come every 5 seconds or so, so a GPU's
  in-flight work arrives just late. xelDash still accepts shares on the previous job for
  1.5 seconds (`STRATUM_STALE_GRACE_MS`); later ones are counted as stale.
- **The dashboard hashrate differs a little from the miner's own.** It is estimated from the
  shares that were accepted, which are random; the miner's figure is what it computes. Over
  an hour they agree closely.
- **No blocks for a long time.** Solo mining pays in whole blocks at random times. The
  dashboard's expected time to a block, current effort and luck show where you stand;
  a round of 200% effort is not unusual.

## Behind the scenes

- Every share is checked with the official XELIS Hash V3 code before it counts.
- Each rig's work carries the key of the address it logged in with, so a block it finds pays that address directly.
- Limits per IP (connections, message rate, invalid shares) keep a broken or hostile client
  from affecting other miners; see [Security](SECURITY.md).
- The Stratum service's details are in its [README](../services/stratum/README.md).
