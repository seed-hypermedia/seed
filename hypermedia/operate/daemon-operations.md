---
name: Daemon operations
summary: This page shows how to find out why a Seed daemon is slow or uses too much memory, with the capture it writes when it gets slow, the read pool, the SQLite page caches, the debug pages and the flag that limits the heap.
---
The [daemon](../software/daemon.md) is the program that stores, indexes and [syncs](../protocol/network.md) Seed content. This page is for the person who runs one, on a [site](../protocol/sites.md) or on their own machine, and finds it slow or large.

The first thing to check is the daemon's `/debug/sqlite` page, on its HTTP port. It shows both things that go wrong under load: the SQLite read pool has no free connection, or the memory in use is far larger than the Go heap. This page explains each, names the debug page to open and the setting to change. The [daemon](../software/daemon.md) page lists the flags and the routes named here.

# Load and the read pool <!-- id:u-49hfsS -->

Every read request takes a connection from the SQLite read pool before it runs. The pool has `max(NumCPU, 12)` connections, set in [storage.go](https://github.com/seed-hypermedia/seed/blob/main/backend/storage/storage.go). A query that holds a connection for seconds takes that share of the node's read capacity away from every other caller. So a call that needs only microseconds of CPU can wait many seconds for a connection. <!-- id:XrIv70xu -->

When a node is at its limit, measure the cost of one call, not the number of requests:

1. Take a CPU profile from `/debug/pprof/profile?seconds=20`. It names the request that holds the connections.
2. Open `/debug/sqlite`. It shows the pool.
3. Count the calls of each method over the same time. Together these give the cost of one call.

A client must not read every page of an expensive listing, such as `ListCitations` for a [document](../protocol/documents.md) that many others cite. The [web app](../software/web.md) reads only one page of those.

A restart only clears the waiting requests for a few minutes. Call a fix proven only after a long period of real traffic, never after the quiet minutes that follow a restart.

# Performance debug captures

Sometimes the daemon starts to answer in seconds what it normally answers in milliseconds, and does not get better by itself. The daemon notices this on its own and writes down what is needed to find the cause.

**What starts it.** Any database operation that lasts 5 seconds or more. `-debug.perf-debug-threshold` changes that time, and `0` turns the whole feature off: nothing is detected, recorded or written.

**What it costs.** Nothing until the daemon gets slow. Then it takes one CPU profile of 10 seconds with five goroutine dumps, and for two minutes it records SQLite's own counters for every SQL statement. On macOS it also runs a few system programs once and a scheduling test that uses a CPU for about two and a half seconds. After that it writes one line a minute for an hour, to show whether the daemon recovers. It does this at most once every 10 minutes, and a new capture ends the timeline of the one before.

**What it writes.** One file, `debug/perf_debug/perf_debug-<date>-<time>.zip`, in the daemon's data directory. The 10 newest are kept. The file holds:

- `goroutines-1.txt` to `goroutines-5.txt`, what every part of the daemon was doing at five moments spread over 10 seconds. A part that is at the same place in all five is stuck there.
- `cpu.pprof`, `mutex.pprof` and `block.pprof`, profiles for `go tool pprof`.
- `process.txt`, with the CPU use of the daemon and of the whole machine during the profile, the memory the machine had left, and how long the Go runtime made work wait. It also holds what the operating system counted over the same time: how much the daemon really read from the disk, what each disk of the machine did and how long a read took, the volume the data directory is on, and the processes that used the most CPU.
- On macOS, the output of system programs as they print it: `processes-start.txt` and `processes-end.txt` (`ps`, every process of every user), `threads-start.txt` and `threads-end.txt` (the daemon's threads and the priority of each), `top.txt`, and `system.txt` (the Mac model and macOS version, the power source, low power mode, the limits macOS puts on the CPUs when the machine is hot, and whether the machine is fully awake). They are there so that a question nobody asked when the capture was designed can be answered without a new capture.
- `sqlite.html`, a copy of `/debug/sqlite` taken when the two minutes end.
- `timeline.txt`, one line a minute for up to an hour after the two minutes: CPU use of the daemon, of the machine and of each CPU, on macOS how long the daemon's threads waited for a CPU and its time on performance cores, disk and memory figures, the size of the WAL, and how many sync scopes are stale.
- `sqlite-end.html`, a copy of `/debug/sqlite` taken when the timeline ends.

The file contains the SQL statements and their arguments, such as document addresses and peer ids, and the names of the eight processes that used the most CPU on the machine. On macOS it also contains the name, user and CPU time of every process running on the machine, but not their arguments. It stays on the machine until somebody sends it.

**If you use the [desktop app](../software/desktop.md) and it got slow:** open Settings, find "App info", open the data directory, go to `daemon/debug/perf_debug` and send the newest zip file to the Seed team. You do not need to save any page or catch the slow moment.

## Reading a capture

Start with the goroutine dumps. They show where the daemon waits:

- **Many parts waiting for a database connection:** the read pool is empty. The parts that hold the connections are the ones to look at next.
- **Parts inside a SQLite call in every dump, and `cpu.pprof` shows them using the CPU:** a query does too much work. The counters below say which one.
- **Parts inside a SQLite call in every dump, and little CPU use:** SQLite waits for the disk, for a CPU or for a lock. `process.txt` says which, see below.
- **Parts waiting on a lock or a channel outside the database:** the problem is in the daemon's own code at that place.

When the daemon is slow and uses little CPU, `process.txt` tells the possible causes apart:

| What `process.txt` shows | Cause |
|---|---|
| The daemon read a lot from disk, and the disk needed many milliseconds for each read | The disk is slow or busy. The volume line says whether it is an external or network disk; swap and compression figures say whether the machine is busy moving memory to disk. |
| The daemon read a lot from disk, and the disk was fast for each read | The amount read is the problem: the database file does not fit in the memory the machine has left. |
| The disk was fast for each read, and the statements on the debug page still needed milliseconds for each page they read | The operating system holds the daemon's reads back. On macOS the disk priority and background lines say so. |
| The daemon's threads waited for a CPU for a time close to the length of the capture, or longer | The daemon does not get to run. The lines below say why. |

When the daemon does not get to run, three lines of `process.txt` say which case it is:

- **Each CPU, % busy.** The CPUs are listed in the order the operating system numbers them. On a Mac with Apple silicon the efficiency cores normally come first, and the cores line gives how many there are of each kind.
- **Threads running or waiting for a CPU.** A number well above the number of CPUs means the whole machine has more work than CPUs; the process list says whose.
- **On macOS, the CPU time the daemon spent on performance cores.** If it is a small part of the daemon's CPU time while the efficiency cores are full and the performance cores are not, macOS keeps the daemon on the slow cores. The scheduling class lines say whether it runs in a low class.

On macOS three more sections say why, so that one capture is enough:

- **Processes of every user by CPU.** The daemon can only read the processes of its own user; this list comes from `ps` and has all of them, with the priority of each. The last line sums up what the processes of other users used, which is the system's own work: indexing, backups, scans.
- **How the operating system treats this process.** The kind of program macOS takes the daemon for, whether App Nap holds it back, the class its main thread was started in, the thermal pressure of the machine and low power mode. A machine that is hot or in low power mode can close its performance cores for everybody.
- **What one thread of this process got.** A test, not a reading: six threads, one after the other, each try to use a CPU for 400 ms. The first asks for no scheduling class, as every thread of the daemon does; the others ask for each class from background to user-interactive. Compare the first with the higher classes:

| What the test shows | Cause |
|---|---|
| The thread with no class got little CPU and no performance-core time; the user-initiated one got nearly all it asked for | macOS holds the daemon back because its threads have no class. Giving them one is the fix. |
| Every thread got little CPU, whatever its class | The machine has no CPU to spare. The process list says who uses it, and `system.txt` whether macOS closed cores. |
| Every thread got nearly all it asked for | The daemon could have had a CPU. The time is lost inside the daemon; look at the goroutine dumps again. |

If the CPUs were idle and the daemon still did not run, the cause is not the CPU; look at the goroutine dumps again.

The counters of the operating system are complete on macOS and partial on Linux, where the daemon reports its own disk reads and the pressure figures of the kernel. Windows has none of them.

During the two minutes, `/debug/sqlite` shows these columns for each statement, under "Performance debug":

| Column | Meaning |
|---|---|
| dur | The time the caller waited for the statement. It includes the Go code that ran between rows and the statements that code ran, so a large value does not mean SQLite was slow. |
| pages read | Pages read from the database file because the connection did not have them in its cache. |
| vm steps | How much work SQLite did for the statement. A slow statement with few of them was waiting, not working. |
| scan steps, sorts, autoindex | Rows visited by full table scans, sorts, and rows put into temporary indexes. High values mean a query without a useful index. |

The "Database" section of the same page shows the size of the database file and of the write-ahead log (WAL), and how the background checkpoint is doing. A WAL that grows and a "behind in a row" count that keeps rising mean that readers stop the daemon from clearing the WAL, which makes every read slower.

The same section counts the sync scopes and how many of them are stale. A sync scope is the stored set of [blobs](../protocol/blobs.md) behind one resource the daemon syncs. A stale scope is rebuilt from scratch the next time it is used, inside a write transaction; nothing rebuilds it before that. Indexing a [Capability](../protocol/permissions.md) blob, a failed index update and some migrations mark every scope stale at once. The section lists how many times each of the first two happened since the daemon started, how many scopes that marked and when it last happened, and `timeline.txt` carries the total. A count that keeps rising means the scopes in use are rebuilt over and over.

# Memory <!-- id:JGMXoiu6 -->

Most of the memory the daemon uses is C heap, not Go heap. Every connection in the pool keeps its own SQLite page cache of up to 256 MiB (`cache_size` in [sqlite.go](https://github.com/seed-hypermedia/seed/blob/main/backend/storage/sqlite.go)). The same limit applies to the in-memory sort buffer of each running ORDER BY or GROUP BY. SQLite frees that memory quickly: in WAL mode a reader drops its whole cache when it starts a read after a commit, and a sort buffer goes away with its statement. <!-- id:Ulhs26Dc -->

The problem is what happens next. glibc, the C library, does not give the freed memory back to the kernel:

- It keeps freed pieces in the arena they came from, and only trims the top of each heap.
- Calls into C run on whichever thread is free, so the pieces spread over dozens of arenas.
- So the process grows to the sum of the highest point of every arena.

On Linux the daemon therefore calls `malloc_trim(0)` once a minute. That gives whole free pages from every arena back to the kernel and touches nothing that is still in use.

Two debug pages show where the memory is:

- `/debug/sqlite` shows every connection's page cache with hit and miss counts, and the database and WAL file sizes. With `-storage.sqlite-memory-stats` it also shows SQLite's heap and its highest point.
- `/debug/malloc` shows the memory the process holds, glibc's totals, the record of trims, and the report for each arena.

`-storage.sqlite-memory-stats` is off by default. To keep the heap total, SQLite takes one lock shared by the whole process on every allocation, and queries that run at the same time then wait for each other. Turn it on only while you look into memory.

`-storage.sqlite-soft-heap-limit` limits the total in use, and turns the total on. Above it, page caches reuse their oldest pages and do not grow. These pages and this flag are for one case: the system kills a daemon for lack of memory at many gigabytes, while its Go heap is under 1 GB.

The `/debug/*` pages follow the same access rules as the rest of the daemon's API.

# See also

- [The Seed daemon](../software/daemon.md), for the flags, the listeners and the `/debug` routes.
- [Self-hosting](./self-hosting.md), for the containers a site runs.
- [The web app](../software/web.md), for the caches and limits that protect the daemon from page rendering.
- [Daemon network reference](./daemon-network.md), for the sync timeouts and constants.
