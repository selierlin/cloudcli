#!/usr/bin/env python3
"""物理删除 CloudCLI 会话（默认干跑；--apply 必须先做快照）。

用法:
  python3 purge.py --targets FILE
  python3 purge.py --targets FILE --apply --confirm HASH --backup /path/auth.db.before-*.backup
  # 可选: --db PATH  --zcode-db PATH  --no-zcode  --opencode-db PATH  --no-opencode
  #       --openclaw-home PATH  --no-openclaw  --trae-home PATH  --no-traecli
  #       --dsh-sessions-root PATH  --no-dsh

--targets FILE: 每行一个 session_id 或 provider_session_id（支持前缀；'#' 注释与空行忽略）。

语义 = 应用内 permanentlyDeleteArchivedSessions({force:true, deletedFromDisk:true})：
  sessions 行 + superseded_provider_sessions 行 + 主/超期 transcript + WorkBuddy 同名残留目录。
  zcode / opencode / openclaw 目标另清各自 provider 库（--no-<provider> 关闭）；
  traecli 另清最新 state_N.sqlite 的 threads 行及 spawn 子树（--no-traecli 关闭）；
  dsh 另清 session 目录及 header.parentSession 子树（--no-dsh 关闭）。

安全：默认只打印计划；--apply 会强制要求 --backup 指向已存在的快照文件。
"""
import argparse
import glob
import hashlib
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys

try:
    from compression import zstd as _zstd
except ImportError:  # Python < 3.14; fall back to the zstd CLI.
    _zstd = None

HOME = os.path.expanduser("~")
DEFAULT_DB = os.path.join(HOME, ".cloudcli/auth.db")
DEFAULT_ZCODE = os.path.join(HOME, ".zcode/cli/db/db.sqlite")
DEFAULT_OPENCODE = os.path.join(HOME, ".local/share/opencode/opencode.db")
DEFAULT_OPENCLAW_HOME = os.path.join(HOME, ".openclaw")
DEFAULT_TRAE_HOME = os.path.join(HOME, ".trae")
DEFAULT_DSH_SESSIONS_ROOT = os.path.join(HOME, ".dsh/sessions")
ROLLOUT = os.path.join(HOME, ".zcode/cli/rollout")

DSH_LOG_RE = re.compile(r"^session(?:\.v(\d+))?\.jsonl(?:\.zstd)?$")


def dsh_read_text(log_path):
    """Decodes one DSH session log (concatenated zstd frames, or plaintext)."""
    try:
        if log_path.endswith(".zstd"):
            with open(log_path, "rb") as handle:
                data = handle.read()
            if _zstd is not None:
                return _zstd.decompress(data).decode("utf-8", "replace")
            return subprocess.run(
                ["zstd", "-dc", log_path], capture_output=True, check=True
            ).stdout.decode("utf-8", "replace")
        with open(log_path, encoding="utf-8", errors="replace") as handle:
            return handle.read()
    except Exception:  # noqa: BLE001 - an unreadable log has no usable header
        return None


def dsh_session_dir_log(session_dir):
    """Picks the newest log generation inside one DSH session directory."""
    try:
        names = [n for n in os.listdir(session_dir) if DSH_LOG_RE.match(n)]
    except OSError:
        return None
    if not names:
        return None
    names.sort(key=lambda n: int(DSH_LOG_RE.match(n).group(1) or 0), reverse=True)
    return os.path.join(session_dir, names[0])


def dsh_session_entries(sessions_root):
    """Returns [{id, parent, dir}] by reading each session header.

    DSH has no central parent index; a delegated session names its parent only
    in the first line of its own log. Mirrors DshSessionSynchronizer's
    readDshSessionEntries.
    """
    entries = []
    try:
        project_dirs = [n for n in os.listdir(sessions_root)
                        if os.path.isdir(os.path.join(sessions_root, n))]
    except OSError:
        return entries
    for project_dir_name in project_dirs:
        project_dir = os.path.join(sessions_root, project_dir_name)
        try:
            session_dirs = [n for n in os.listdir(project_dir)
                            if os.path.isdir(os.path.join(project_dir, n))
                            and not n.startswith(".tmp-")]
        except OSError:
            continue
        for session_dir_name in session_dirs:
            session_dir = os.path.join(project_dir, session_dir_name)
            log_path = dsh_session_dir_log(session_dir)
            if not log_path:
                continue
            header = None
            text = dsh_read_text(log_path)
            if text:
                try:
                    first = json.loads(text.splitlines()[0])
                    if isinstance(first, dict) and first.get("type") == "session":
                        header = first
                except (IndexError, ValueError):
                    header = None
            entries.append({
                "id": (header or {}).get("id") or session_dir_name,
                "parent": (header or {}).get("parentSession"),
                "dir": session_dir,
            })
    return entries



def trae_state_db_path(trae_home):
    """TRAE CLI numbers its stores (state_1.sqlite, state_2.sqlite, ...).

    The highest number is the live one; the filename is not stable across CLI
    upgrades. Mirrors getTraeStateDbPath in traecli-models.provider.ts.
    """
    cli_dir = os.path.join(trae_home, "cli")
    try:
        entries = os.listdir(cli_dir)
    except OSError:
        return None
    best = None
    for name in entries:
        m = re.match(r"state_(\d+)\.sqlite$", name)
        if not m:
            continue
        index = int(m.group(1))
        if best is None or index > best[0]:
            best = (index, os.path.join(cli_dir, name))
    return best[1] if best else None

# OpenClaw keeps one shared store *per agent* (`agents/<agentId>/agent/
# openclaw-agent.sqlite`); a session key is `agent:<agentId>:<key>`. Like
# zcode/opencode the app row is only an index, so deleting it alone lets the next
# scan re-index the session — the store rows must go too. Mirrors
# OpenclawSessionSynchronizer.deleteProviderSession.
OPENCLAW_SESSION_KEY_RE = re.compile(r"^agent:([^:]+):")
# Cleared per window id, then session_windows/session_nodes by session_key.
OPENCLAW_WINDOW_TABLES = [
    "session_transcript_active_events",
    "transcript_events",
    "session_transcript_index_state",
]


def openclaw_agent_id(session_key):
    m = OPENCLAW_SESSION_KEY_RE.match(session_key or "")
    return m.group(1) if m else None


def openclaw_agent_db_path(openclaw_home, agent_id):
    return os.path.join(openclaw_home, "agents", agent_id, "agent", "openclaw-agent.sqlite")


def openclaw_agent_ids(openclaw_home):
    base = os.path.join(openclaw_home, "agents")
    try:
        entries = os.listdir(base)
    except OSError:
        return []
    return [e for e in entries if os.path.exists(openclaw_agent_db_path(openclaw_home, e))]

# providers whose sessions live in one shared sqlite store instead of per-session
# files: the app row is only an index, so deleting it alone leaves the session
# behind and the next scan re-indexes it (this is why the app calls the
# provider's deleteProviderSession; the script must do the same).
#
# Each entry: db path, tables addressed by `session_id` (in deletion order —
# `part` precedes `message` because its FK points at message, not session), and
# tables addressed by `aggregate_id` (the event tree, which has no session
# column). Mirrors ZCODE_SESSION_REFERENCING_TABLES and
# OPENCODE_SESSION_REFERENCING_TABLES / OPENCODE_EVENT_TABLES in the providers;
# every table carrying `session_id` is listed rather than relying on cascades.
SHARED_DB_PROVIDERS = {
    "zcode": {
        "db": DEFAULT_ZCODE,
        "flag": "no_zcode",
        "path_flag": "zcode_db",
        "id_column": "id",
        "session_id_tables": [
            "part",
            "message",
            "session_entry",
            "todo",
            "session_target",
            "session_input",
            "model_usage",
            "turn_usage",
            "tool_usage",
            "input_history",
            "dwf_actor",
        ],
        "aggregate_id_tables": [],
    },
    "opencode": {
        # NB: not ~/.opencode/ — that directory does not exist; opencode stores
        # its database under the XDG data dir.
        "db": DEFAULT_OPENCODE,
        "flag": "no_opencode",
        "path_flag": "opencode_db",
        "id_column": "id",
        "session_id_tables": [
            "part",
            "message",
            "session_context_epoch",
            "session_input",
            "session_message",
            "todo",
            "session_share",
        ],
        "aggregate_id_tables": ["event", "event_sequence"],
    },
}


def check_backup(path, db):
    if not os.path.isfile(path) or not os.path.isfile(db) or os.path.samefile(path, db):
        sys.exit("快照必须是独立的 SQLite 文件")
    try:
        backup = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
        try:
            backup.execute("select 1 from sessions limit 1").fetchone()
        finally:
            backup.close()
    except sqlite3.Error as exc:
        sys.exit(f"快照不可读或缺 sessions 表：{exc}")


def confirm_targets(prefixes, targets, store_only, openclaw, args):
    rows = [("app", r["provider"], r["session_id"], r["provider_session_id"] or "",
             r["isArchived"], r["isPinned"]) for r in targets]
    rows += [("store", provider, sid, "", None, None)
             for provider, ids in store_only.items() for sid in ids]
    rows += [("store", "openclaw", sid, "", None, None) for sid in openclaw]
    for prefix in prefixes:
        matches = [r for r in rows if r[2].startswith(prefix) or r[3].startswith(prefix)]
        if len(matches) != 1:
            sys.exit(f"目标 {prefix} 未匹配或有歧义：{matches}")
    digest = hashlib.sha256(json.dumps(sorted(rows)).encode()).hexdigest()
    if args.apply and args.confirm != digest:
        sys.exit("缺少干跑 --confirm 或目标集合已变化，请重新干跑核对")
    return digest


def load_targets(path):
    out = []
    with open(path, encoding="utf-8") as f:
        for line in f:
            s = line.strip()
            if s and not s.startswith("#"):
                out.append(s)
    return out


def dir_size(d):
    total = 0
    for dp, _, fn in os.walk(d):
        for f in fn:
            try:
                total += os.path.getsize(os.path.join(dp, f))
            except OSError:
                pass
    return total


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--targets", required=True)
    ap.add_argument("--confirm", help="干跑输出的目标集合摘要，--apply 必填")
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--backup", help="--apply 必填：已存在的一致性快照路径")
    ap.add_argument("--db", default=DEFAULT_DB)
    ap.add_argument("--zcode-db", default=DEFAULT_ZCODE)
    ap.add_argument("--no-zcode", action="store_true")
    ap.add_argument("--opencode-db", default=DEFAULT_OPENCODE)
    ap.add_argument("--no-opencode", action="store_true")
    ap.add_argument("--openclaw-home", default=DEFAULT_OPENCLAW_HOME)
    ap.add_argument("--no-openclaw", action="store_true")
    ap.add_argument("--trae-home", default=DEFAULT_TRAE_HOME)
    ap.add_argument("--no-traecli", action="store_true")
    ap.add_argument("--dsh-sessions-root", default=DEFAULT_DSH_SESSIONS_ROOT)
    ap.add_argument("--no-dsh", action="store_true")
    args = ap.parse_args()

    shared_dbs = {}
    for provider, spec in SHARED_DB_PROVIDERS.items():
        if getattr(args, spec["flag"]):
            continue
        spec = dict(spec, db=getattr(args, spec["path_flag"]))
        shared_dbs[provider] = spec

    prefixes = load_targets(args.targets)
    if not prefixes:
        sys.exit("目标文件为空")

    if args.apply:
        if not args.backup:
            sys.exit("--apply 需要 --backup <已存在的快照路径>（先做 sqlite3 .backup）")
        check_backup(args.backup, args.db)

    con = sqlite3.connect(args.db if args.apply else f"file:{args.db}?mode=ro", uri=not args.apply)
    con.row_factory = sqlite3.Row
    all_rows = con.execute(
        "select session_id,provider,provider_session_id,custom_name,jsonl_path,isArchived,"
        "isPinned from sessions").fetchall()

    targets = []
    for r in all_rows:
        for p in prefixes:
            if r["session_id"].startswith(p) or (r["provider_session_id"] or "").startswith(p):
                targets.append(r)
                break

    # 共享库独有目标：cloudcli 未收录它们（增量游标/DB 重建会漏掉），
    # 因此上面永远匹配不到 —— 但它们的会话仍在 provider 库里占地方，
    # 且 watcher 会把它们重新索引回来。
    store_only = {p: [] for p in shared_dbs}
    known_ids = set()
    for r in all_rows:
        known_ids.update((r["provider"], x) for x in (r["session_id"], r["provider_session_id"]) if x)
    for provider, spec in shared_dbs.items():
        if not os.path.exists(spec["db"]):
            continue
        # 活动库不能加 immutable=1：它会跳过 WAL，读不到未 checkpoint 的提交。
        s = sqlite3.connect(f"file:{spec['db']}?mode=ro", uri=True)
        try:
            store_ids = [x[0] for x in s.execute(f"select {spec['id_column']} from session")]
        finally:
            s.close()
        for p in prefixes:
            for sid in store_ids:
                if sid.startswith(p) and (provider, sid) not in known_ids and sid not in store_only[provider]:
                    store_only[provider].append(sid)

    # openclaw 的库是「每个 agent 一个 store」，键是 session_key —— 不能套上面单库
    # 的循环，单独扫。
    openclaw_store_only = []
    if not args.no_openclaw:
        for agent_id in openclaw_agent_ids(args.openclaw_home):
            dbp = openclaw_agent_db_path(args.openclaw_home, agent_id)
            s = sqlite3.connect(f"file:{dbp}?mode=ro", uri=True)
            try:
                keys = [x[0] for x in s.execute("select session_key from session_nodes")]
            finally:
                s.close()
            for p in prefixes:
                for k in keys:
                    if k.startswith(p) and ("openclaw", k) not in known_ids and k not in openclaw_store_only:
                        openclaw_store_only.append(k)

    store_only_total = sum(len(v) for v in store_only.values()) + len(openclaw_store_only)
    if not targets and not store_only_total:
        sys.exit("没有会话匹配这些前缀（先跑 inventory.py 核对 id）")

    digest = confirm_targets(prefixes, targets, store_only, openclaw_store_only, args)
    tgt_sids = {r["session_id"] for r in targets}
    live_psids = {r["provider_session_id"] for r in all_rows
                  if r["provider_session_id"] and r["session_id"] not in tgt_sids}

    live_paths = {os.path.realpath(path) for sid, path in con.execute(
        "select session_id,jsonl_path from sessions union all "
        "select session_id,jsonl_path from superseded_provider_sessions")
        if path and sid not in tgt_sids}

    def protected(path):
        real = os.path.realpath(path)
        if real in live_paths or (os.path.isdir(path) and any(p.startswith(real + os.sep) for p in live_paths)):
            print(f"    ⚠ 跳过非目标会话仍引用的路径：{path}")
            return True
        return False

    store_note = "，".join(
        [f"{len(v)} 条 {p} 库独有（cloudcli 未收录）" for p, v in store_only.items() if v]
        + ([f"{len(openclaw_store_only)} 条 openclaw 库独有（cloudcli 未收录）"] if openclaw_store_only else []))
    print(f"{'APPLY' if args.apply else 'DRY-RUN'}：命中 {len(targets)} 条会话"
          f"{f'，另有 {store_note}' if store_note else ''}\n")

    for provider, ids in store_only.items():
        for sid in ids:
            print(f"### {sid} [{provider}] 库外（cloudcli 未收录） arch=- fork_dep=0 sup=0")
    for sid in openclaw_store_only:
        print(f"### {sid} [openclaw] 库外（cloudcli 未收录） arch=- fork_dep=0 sup=0")

    files, dirs, missing, freed = [], [], [], 0
    fork_warn = []
    # session_read_state 是后加的表（schema.ts 用 CREATE TABLE IF NOT EXISTS，
    # migrations.ts 才建索引）。老库或手工快照可能没有它，硬删会在「文件已删、
    # DB 未提交」之后抛错，还把收尾的 integrity_check 与汇总一起跳过。
    has_read_state = bool(con.execute(
        "select 1 from sqlite_master where type='table' and name='session_read_state'"
    ).fetchone())
    if not has_read_state:
        print("提示：该库没有 session_read_state 表，跳过读水位清理（不影响会话删除）\n")

    for r in targets:
        sid, prov, psid, name, jp = r["session_id"], r["provider"], r["provider_session_id"], r["custom_name"], r["jsonl_path"]
        nfork = con.execute("select count(*) from sessions where forked_from_session_id=?", (sid,)).fetchone()[0]
        if nfork:
            fork_warn.append((sid, nfork))
        # 归档归属（用户把会话挂在某个父会话下）不是外键，删父必须显式清空，
        # 否则子会话指向一条不存在的行。与应用侧 deleteSessionRowsWhere 同口径。
        nchild = con.execute("select count(*) from sessions where parent_session_id=?", (sid,)).fetchone()[0]
        sup = con.execute(
            "select provider_session_id,jsonl_path from superseded_provider_sessions where session_id=?",
            (sid,)).fetchall()
        # 置顶不豁免于删除（2026-11-12 用户口径），但置顶是显式动作，标在
        # 条目本行上——单独打一串会跟清单分离，看不出哪条被删的是置顶。
        pin = " pin=1" if r["isPinned"] else ""
        print(f"### {sid} [{prov}] psid={psid} arch={r['isArchived']} fork_dep={nfork} child={nchild} "
              f"sup={len(sup)}{pin}  {(name or '')[:42]}")
        if nchild:
            print(f"    release {nchild} 条子会话的归属（parent_session_id → NULL，子会话本身保留）")

        paths = [p for p in [jp] if p] + [p[1] for p in sup if p[1]]
        for p in paths:
            if protected(p):
                continue
            if os.path.exists(p):
                sz = os.path.getsize(p)
                if args.apply:
                    os.remove(p)
                files.append(p)
                freed += sz
                print(f"    file  {sz // 1024:>7}K  {p.replace(HOME, '~')}")
            else:
                missing.append(p)
                print(f"    MISS            {p.replace(HOME, '~')}")

        if prov == "workbuddy" and jp:
            base = os.path.dirname(jp)
            for u in [psid] + [p[0] for p in sup if p[0]]:
                if not u:
                    continue
                d = os.path.join(base, u)
                if not os.path.isdir(d):
                    continue
                if u in live_psids or protected(d):
                    print(f"    !!skip dir（其它在库会话仍引用）: {d.replace(HOME, '~')}")
                    continue
                sz = dir_size(d)
                if args.apply:
                    shutil.rmtree(d)
                dirs.append(d)
                freed += sz
                print(f"    dir   {sz // 1024:>7}K  {d.replace(HOME, '~')}")

        if args.apply:
            con.execute("update sessions set parent_session_id=NULL where parent_session_id=?", (sid,))
            con.execute("delete from superseded_provider_sessions where session_id=?", (sid,))
            # 读水位表没有指向 sessions 的外键（schema.ts 明说「session delete must
            # clear its rows explicitly」）。按 session_id 显式删，与 sessions.db.ts
            # 的 reclaimReadStateFor 等价——不删才会留下孤儿。
            if has_read_state:
                con.execute("delete from session_read_state where session_id=?", (sid,))
            con.execute("delete from sessions where session_id=?", (sid,))
            con.commit()  # 逐条落库：中途任何崩溃不回滚已删目标（文件删除不可逆，DB 必须跟上）

    # ---- 共享库 provider（zcode / opencode）----
    # 会话没有各自的 transcript 文件，provider 库才是真源；只删 cloudcli 行的话
    # watcher 会把会话重新索引回来（应用内的 deleteProviderSession 同理）。
    for provider, spec in shared_dbs.items():
        ids = set(store_only[provider])
        for r in targets:
            if r["provider"] == provider:
                ids |= {x for x in (r["session_id"], r["provider_session_id"]) if x}
        if not ids or not os.path.exists(spec["db"]):
            continue

        store = sqlite3.connect(spec["db"])
        try:
            store.execute("PRAGMA foreign_keys=ON")
            have = {x[0] for x in store.execute(f"select {spec['id_column']} from session")}
            hit = sorted(ids & have)
            # opencode 的子会话（parent_id 指向父会话）跟着父会话一起删：
            # 扫描 SQL 有 `parent_id IS NULL`，留下的子会话既不会被索引也永远
            # 不会被清掉，是看不见的死数据。
            if provider == "opencode" and hit:
                qh = ",".join("?" * len(hit))
                children = [x[0] for x in store.execute(
                    f"select id from session where parent_id in ({qh})", hit)
                    if x[0] not in hit]
                if children:
                    print(f"    （含 {len(children)} 条子会话）")
                    hit = sorted(set(hit) | set(children))
            print(f"\n--- {provider} 库：命中 {len(hit)} 条 ---")
            if hit:
                q = ",".join("?" * len(hit))
                # 先只读统计所有候选表，让清单说清每张表会少多少行。
                counted = {}
                for t in spec["session_id_tables"]:
                    try:
                        n = store.execute(
                            f"select count(*) from {t} where session_id in ({q})", hit).fetchone()[0]
                    except sqlite3.Error:
                        continue
                    if n:
                        counted[t] = n
                        print(f"    {t}: {n} 行")
                for t in spec["aggregate_id_tables"]:
                    try:
                        n = store.execute(
                            f"select count(*) from {t} where aggregate_id in ({q})", hit).fetchone()[0]
                    except sqlite3.Error:
                        continue
                    if n:
                        counted[t] = n
                        print(f"    {t}: {n} 行")
                if args.apply:
                    # 顺序：先按 session_id 清空从属表（part 挂在 message 上，
                    # 先 part 后 message 才不依赖级联是否生效），再删 session。
                    for t in spec["session_id_tables"]:
                        try:
                            store.execute(f"delete from {t} where session_id in ({q})", hit)
                        except sqlite3.Error:
                            pass  # 该 schema 版本没有这张表
                    for t in spec["aggregate_id_tables"]:
                        try:
                            store.execute(f"delete from {t} where aggregate_id in ({q})", hit)
                        except sqlite3.Error:
                            pass
                    store.execute(f"delete from session where {spec['id_column']} in ({q})", hit)
                    store.commit()
        finally:
            store.close()

        if provider == "zcode":
            for f in sorted(glob.glob(os.path.join(ROLLOUT, "model-io-*.jsonl"))):
                rid = os.path.basename(f).replace("model-io-", "").replace(".jsonl", "")
                if rid in ids:
                    sz = os.path.getsize(f)
                    if args.apply:
                        os.remove(f)
                    freed += sz
                    print(f"    rollout  {f.replace(HOME, '~')}")

    # ---- traecli：threads 共享库 ----
    # 子代理线程（thread_spawn_edges 的 child）不会进会话索引，用户只能删到主
    # 会话。只删 app 行和 rollout 的话，threads 行会被 watcher 重新索引，子线程
    # 则成为永远不可见的死数据。与应用侧 deleteProviderSession 同口径：递归删
    # 整棵 spawn 子树，再删各自的 rollout / .artifacts / .lock。
    if not args.no_traecli:
        trae_db = trae_state_db_path(args.trae_home)
        if trae_db and os.path.exists(trae_db):
            trae_ids = set()
            for r in targets:
                if r["provider"] == "traecli":
                    trae_ids.update(x for x in (r["provider_session_id"], r["session_id"]) if x)

            store = (sqlite3.connect(trae_db) if args.apply
                     else sqlite3.connect(f"file:{trae_db}?mode=ro", uri=True))
            try:
                store.execute("PRAGMA foreign_keys=ON")
                have = {x[0] for x in store.execute("select id from threads")}
                hit = set(trae_ids & have)
                # Walk the spawn tree; a spawned agent may itself spawn agents.
                # 旧版本 store 没有 thread_spawn_edges 表，按「没有子线程」处理。
                has_spawn_edges = bool(store.execute(
                    "select 1 from sqlite_master where type='table' and name='thread_spawn_edges'"
                ).fetchone())
                frontier = list(hit) if has_spawn_edges else []
                while frontier:
                    q = ",".join("?" * len(frontier))
                    children = [x[0] for x in store.execute(
                        f"select child_thread_id from thread_spawn_edges where parent_thread_id in ({q})",
                        frontier)]
                    frontier = [x for x in children if x not in hit]
                    hit.update(frontier)
                hit = sorted(hit & have)

                if hit:
                    print(f"\n--- traecli 库：命中 {len(hit)} 条（含 spawn 子树）---")
                    q = ",".join("?" * len(hit))
                    rollout_rows = store.execute(
                        f"select rollout_path from threads where id in ({q})", hit).fetchall()
                    for table, column in [
                        ("thread_spawn_edges", "parent_thread_id"),
                        ("thread_goals", "thread_id"),
                        ("trae_thread_credit_sessions", "thread_id"),
                    ]:
                        try:
                            if table == "thread_spawn_edges":
                                n = store.execute(
                                    f"select count(*) from {table} where parent_thread_id in ({q}) "
                                    f"or child_thread_id in ({q})", hit + hit).fetchone()[0]
                            else:
                                n = store.execute(
                                    f"select count(*) from {table} where {column} in ({q})", hit).fetchone()[0]
                        except sqlite3.Error:
                            continue
                        if n:
                            print(f"    {table}: {n} 行")
                    print(f"    threads: {len(hit)} 行")

                    if args.apply:
                        for table, column in [
                            ("thread_spawn_edges", "parent_thread_id"),
                            ("thread_goals", "thread_id"),
                            ("trae_thread_credit_sessions", "thread_id"),
                        ]:
                            try:
                                if table == "thread_spawn_edges":
                                    store.execute(
                                        f"delete from {table} where parent_thread_id in ({q}) "
                                        f"or child_thread_id in ({q})", hit + hit)
                                else:
                                    store.execute(f"delete from {table} where {column} in ({q})", hit)
                            except sqlite3.Error:
                                pass  # 该 schema 版本没有这张表
                        store.execute(f"delete from threads where id in ({q})", hit)
                        store.commit()

                    # 文件在 DB 提交后处理；dry-run 只统计。主会话的 rollout 已在
                    # 上面的通用循环里处理过，按路径去重避免重复计数。
                    for (rollout_path,) in rollout_rows:
                        if not rollout_path:
                            continue
                        paths = [
                            rollout_path,
                            re.sub(r"\.jsonl$", ".artifacts", rollout_path),
                            f"{rollout_path}.lock",
                        ]
                        for path_to_remove in paths:
                            if path_to_remove in files or not os.path.exists(path_to_remove) or protected(path_to_remove):
                                continue
                            is_dir = os.path.isdir(path_to_remove)
                            sz = dir_size(path_to_remove) if is_dir else os.path.getsize(path_to_remove)
                            if args.apply:
                                if is_dir:
                                    shutil.rmtree(path_to_remove)
                                else:
                                    os.remove(path_to_remove)
                            files.append(path_to_remove)
                            freed += sz
                            print(f"    file  {sz // 1024:>7}K  {path_to_remove.replace(HOME, '~')}")
            finally:
                store.close()

    # ---- dsh：每个 session 一个目录，子代理关系只在 header.parentSession 里 ----
    # 子会话不会进会话索引，用户只能删到主会话。只删 app 行和主 session 的
    # jsonl 会留下子会话目录；这里按 header 重建 spawn 子树并整目录删除。
    if not args.no_dsh:
        dsh_target_ids = set()
        dsh_target_dirs = set()
        for r in targets:
            if r["provider"] != "dsh":
                continue
            dsh_target_ids.update(x for x in (r["provider_session_id"], r["session_id"]) if x)
            if r["jsonl_path"]:
                dsh_target_dirs.add(os.path.dirname(r["jsonl_path"]))
        # 只有存在 dsh 目标时才扫描会话目录：重建子树要逐条解压日志头，代价不低。
        dsh_entries = (dsh_session_entries(args.dsh_sessions_root)
                       if dsh_target_ids or dsh_target_dirs else [])
        if dsh_entries or dsh_target_dirs:
            children_by_parent = {}
            for entry in dsh_entries:
                if entry["parent"]:
                    children_by_parent.setdefault(entry["parent"], []).append(entry)
            # 已被单独索引的非目标子会话不在确认清单内，连同其子树保留。
            indexed = {x for r in all_rows if r["provider"] == "dsh" and r["session_id"] not in tgt_sids
                       for x in (r["session_id"], r["provider_session_id"]) if x}
            seen = set(dsh_target_ids)
            frontier = list(dsh_target_ids)
            child_dirs = []
            while frontier:
                parent_id = frontier.pop()
                for child in children_by_parent.get(parent_id, []):
                    if child["id"] in seen or child["id"] in indexed:
                        continue
                    seen.add(child["id"])
                    child_dirs.append(child["dir"])
                    frontier.append(child["id"])
            dirs_to_remove = sorted(set(child_dirs) | dsh_target_dirs)
            if dirs_to_remove:
                print(f"\n--- dsh 会话目录：命中 {len(dirs_to_remove)} 个（含 spawn 子树）---")
                for dir_path in dirs_to_remove:
                    if not os.path.isdir(dir_path) or protected(dir_path):
                        continue
                    sz = dir_size(dir_path)
                    if not args.apply:
                        # The generic loop already counted the target's log file.
                        for counted in files:
                            if os.path.dirname(counted) == dir_path and os.path.exists(counted):
                                sz -= os.path.getsize(counted)
                    if args.apply:
                        shutil.rmtree(dir_path)
                    freed += sz
                    print(f"    dir   {sz // 1024:>7}K  {dir_path.replace(HOME, '~')}")

    # ---- openclaw：每个 agent 一个共享 store ----
    if not args.no_openclaw:
        oc_ids = set(openclaw_store_only)
        for r in targets:
            if r["provider"] == "openclaw":
                oc_ids.update(x for x in (r["session_id"], r["provider_session_id"]) if x)
        by_agent = {}
        unshaped = set()
        for k in oc_ids:
            a = openclaw_agent_id(k)
            (by_agent.setdefault(a, set()).add(k) if a else unshaped.add(k))
        if unshaped:
            print(f"\n    （{len(unshaped)} 条 openclaw 目标非 session_key 形态，无 store 行，仅删 app 行）")
        for agent_id in sorted(by_agent):
            dbp = openclaw_agent_db_path(args.openclaw_home, agent_id)
            if not os.path.exists(dbp):
                continue
            store = sqlite3.connect(dbp)
            try:
                store.execute("PRAGMA foreign_keys=ON")
                have = {x[0] for x in store.execute("select session_key from session_nodes")}
                hit = sorted(by_agent[agent_id] & have)
                print(f"\n--- openclaw[{agent_id}] 库：命中 {len(hit)} 条 ---")
                if not hit:
                    continue
                q = ",".join("?" * len(hit))
                windows = [x[0] for x in store.execute(
                    f"select session_id from session_windows where session_key in ({q})", hit)
                    if x[0]]
                if windows:
                    wq = ",".join("?" * len(windows))
                    for t in OPENCLAW_WINDOW_TABLES:
                        try:
                            n = store.execute(
                                f"select count(*) from {t} where session_id in ({wq})", windows).fetchone()[0]
                        except sqlite3.OperationalError as exc:
                            if str(exc) != f"no such table: {t}":
                                raise
                            continue
                        if n:
                            print(f"    {t}: {n} 行")
                    print(f"    session_windows: {len(windows)} 行")
                    if args.apply:
                        for t in OPENCLAW_WINDOW_TABLES:
                            try:
                                store.execute(f"delete from {t} where session_id in ({wq})", windows)
                            except sqlite3.OperationalError as exc:
                                if str(exc) != f"no such table: {t}":
                                    raise
                if args.apply:
                    store.execute(f"delete from session_windows where session_key in ({q})", hit)
                    store.execute(f"delete from session_nodes where session_key in ({q})", hit)
                    store.commit()
            finally:
                store.close()

    if args.apply:
        con.commit()
        ic = con.execute("pragma integrity_check").fetchone()[0]
        left = con.execute("select count(*), sum(case when isArchived=1 then 1 else 0 end) from sessions").fetchone()
        print(f"\nintegrity_check: {ic}；剩余 sessions {left[0]}（已归档 {left[1]}）")
    else:
        print(f"\n（干跑：未做任何修改。确认后加 --apply --confirm {digest} --backup <快照> 执行。）")
    con.close()

    if fork_warn:
        print("\n⚠️ 以下目标有 fork 下游，确认前请三思：")
        for sid, n in fork_warn:
            print(f"   {sid} <- {n} fork(s)")
    print(f"汇总：文件 {len(files)}，目录 {len(dirs)}，缺失 {len(missing)}，约释放 {freed / 1024 / 1024:.1f} MB")


if __name__ == "__main__":
    main()
